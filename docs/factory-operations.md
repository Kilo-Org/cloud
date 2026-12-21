# Factory operations

Use this runbook for the internal `/factory` entry point on `kilocode-app` **Production only**.
Cloud controls admission. The separate Neon database and private Blob store hold Factory data,
not permissions. Access does not establish ownership of an instruction or authorize dispatch.
Use synthetic content only until resource ownership is enforced separately.

## Cut over with Factory off

1. Leave `FACTORY_ENABLED` unset. If previously enabled, unset it and redeploy the current
   release first. Verify the menu item is absent and a signed-in request to a known instruction
   returns 404. Drain old deployments and prevent access through old deployment URLs.
2. Use **Deploy to Production** for the shared Cloud migration and the new permission gate.
   Wait for its database gate before promoting code. The admin-only `can_access_factory`
   column defaults to false, including for Superadmins and former testers. Do not backfill
   from historical records or promote anyone to enroll them.
3. Verify the storage configuration below while the switch is still off. Re-authorize only
   approved existing admins on the new release. Never enable an old grant reader.

## Dedicated storage

Create or reuse a dedicated Neon project, database `factory`, and login role `factory_app`
without owner or administrative memberships. Do not connect the Neon integration to the app,
change `POSTGRES_URL`, or run Factory migrations against Cloud. Keep the **direct**, non-pooled
owner URL in Infisical, outside the Web workload. Inject it as `FACTORY_MIGRATION_DATABASE_URL`
only for the following migration command from the repository root, then clear it from the shell:

```bash
pnpm --filter web factory:migrate --apply
```

The migrator uses its own lock and `factory_migrations` ledger. If another migration is running,
wait for it to finish before retrying. Reapplying a completed migration is safe.

During provisioning or migration, have the database administrator apply these privileges in
`factory`. The pin upsert needs column-level `UPDATE (version_id)` even for same-version retries.
Withdraw the previous enrollment privileges on upgrades. Do not delete historical rows.

```sql
REVOKE CONNECT ON DATABASE factory FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE factory TO factory_app;
GRANT USAGE ON SCHEMA factory TO factory_app;
GRANT SELECT, INSERT ON factory.attempt_instructions TO factory_app;
GRANT UPDATE (version_id) ON factory.attempt_instructions TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.instruction_versions TO factory_app;
GRANT UPDATE (state) ON factory.instruction_versions TO factory_app;
REVOKE ALL PRIVILEGES ON factory.access_grants, factory.journal FROM factory_app;
```

Check that `factory_app` can run `SELECT 1 FROM factory.instruction_versions LIMIT 0` and
cannot read or modify historical enrollment or journal data, including via inherited privileges.
Publish the **pooled TLS** runtime URL as `FACTORY_DATABASE_URL` in Infisical Cloud EU, project
`kilo`, production `/workloads/web`. Check the deployed [Web STS policy](../services/sts/policy/web.yaml)
and [Web secret names](../apps/web/src/production-secret-names.ts). Never deploy the owner URL.

In the dedicated **Private** Vercel Blob store's **Projects** tab, connect only `kilocode-app`
Production with prefix `FACTORY_BLOB`. Confirm `FACTORY_BLOB_STORE_ID` and Vercel-managed OIDC
are available. Leave the static read-write token unchecked. Do not supply a static token, use
a default store, or expose either store to Preview, Development, or the AI gateway.

## Access and verification

1. As a Superadmin, open `/admin/admins`, verify the account, choose **Manage**, change only
   **Factory access**, then **Save permissions** and complete step-up. No database access is
   needed. Check the roster, attributed account note and `admin.permissions.set` audit event.
   The affected user must sign in again. Permission changes work even if Factory storage is down.
2. Only after rollout approval, set `FACTORY_ENABLED=true` in `kilocode-app` Production and
   redeploy. Both `VERCEL_ENV` and `VERCEL_TARGET_ENV` must be `production`. This switch does
   not launch work or alter GitHub access.
3. With a permitted active admin, check the account menu and `/factory`. For an approved synthetic
   ready version, check `/api/factory/instructions/<version-id>` returns a private, no-store
   attachment. Do not record credentials, object URLs or content. The page does not create versions.
4. Without permission, including as a Superadmin or former tester, verify the item is hidden,
   direct access is not found and the download returns 404. API tokens are not browser sessions.
   Revoke via **Manage** and verify the next request cannot retrieve content, including with the old
   session. Recheck after sign-in. Removal of platform admin access also clears the permission.

## Failure, rollback and cleanup

If verification fails, unset `FACTORY_ENABLED` and redeploy before rolling back. Confirm denial
and ordinary Cloud page health. Changing a Vercel setting alone does not change a deployed build.
Keep the additive migration and both stores intact. Clear test permissions via **Manage** on the
new release before reverting; an older release cannot clear the bit on demotion. Keep Factory off
until the corrected gate is deployed and approved accounts are reviewed again.

An unavailable primary, missing runtime secret, failed storage probe or missing managed identity
must not admit a request. Expect a hidden menu, a retry state or a failed download (503 for a
storage failure). Check Web STS, the dedicated role and the private store binding; never fall back
to shared storage. Remove test access after verification. For failed instruction uploads, the
`cleanAbandonedFactoryInstructions` helper processes up to 25 pending or abandoned versions older
than one hour per call. Retry failed cleanup; never delete ready or pinned objects, the journal,
the migration ledger or historical enrollment data as part of rollback.
