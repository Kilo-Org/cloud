# KFactory operations

Use this runbook for the internal `/kfactory` entry point and owner-scoped personal KFactory API on `kilocode-app` **Production only**.
Cloud controls admission. The separate Neon database and private Blob store hold KFactory data,
not permissions. Access does not establish ownership of an instruction or authorize dispatch.
Browser routes require a browser session; API paths require supported personal authentication and
check ownership separately from the Cloud permission. Do not record credentials, object URLs, caller
keys or content.

## Cut over with KFactory off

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
change `POSTGRES_URL`, or run KFactory migrations against Cloud. Keep the **direct**, non-pooled
owner URL in Infisical, outside the Web workload. Inject it as `FACTORY_MIGRATION_DATABASE_URL`
only for the following migration command from the repository root, then clear it from the shell:

```bash
pnpm --filter web kfactory:migrate --apply
```

The migrator uses its own lock and `factory_migrations` ledger. If another migration is running,
wait for it to finish before retrying. Reapplying a completed migration is safe. Run the migration
only inside the KFactory-off cutover window while `FACTORY_ENABLED` is unset or false and no KFactory
runtime is writing: the transactional migrator builds indexes and validates check constraints on
the existing historical `journal` and `instruction_versions` tables under table locks.

During provisioning or migration, have the database administrator apply these privileges in
`factory`. The pin upsert needs column-level `UPDATE (version_id)` even for same-version retries.
Owner-scoped content and journal reads need `SELECT`, while the runtime role must not update or
delete audit rows, change idempotency hashes or delete idempotency records. Configuration
revisions and their named skills, and task revisions, their milestones, units, condition bindings
and checklists, are append-only: the runtime role may read and insert them and update only a
configuration's or task's version, current revision and `updated_at`. Task documents follow the
same split: `documents` may update only its version, current revision, retirement timestamp and
`updated_at`, while `document_revisions` is append-only; the runtime role may not delete document
rows or revisions. Artifact publications, acceptance decisions, consumption pin and acknowledgment
receipts, handoff revisions and outputs, and context links are append-only; `handoffs` may update
only its version, current revision and `updated_at`, and the runtime role may not delete any of
them. Task messages are append-only communication records: the runtime role may select and insert
`messages` rows (including `USAGE, SELECT` on `factory.messages_sequence_seq` for its default
creation sequence) and may not update or delete them. Configuration workflow
defaults are stored in the nullable `configuration_revisions.workflow` JSONB column; the existing
table-level `SELECT, INSERT` grant covers that column, and no new grant is required for the
additive migration. Profile bindings and publications are separate mutable projection state: the
runtime may insert, update only their state/timestamp/identity link columns and delete bindings,
managed identities or publication state only through binding cleanup or publication reconciliation;
it may not update or delete configuration revisions or managed publication history elsewhere.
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
GRANT SELECT, INSERT, DELETE ON factory.content_versions TO factory_app;
GRANT UPDATE (state) ON factory.content_versions TO factory_app;
GRANT SELECT, INSERT ON factory.journal TO factory_app;
GRANT SELECT, INSERT ON factory.idempotency_records TO factory_app;
GRANT UPDATE (response) ON factory.idempotency_records TO factory_app;
GRANT SELECT, INSERT ON factory.configurations TO factory_app;
GRANT UPDATE (version, current_revision_id, updated_at) ON factory.configurations TO factory_app;
GRANT SELECT, INSERT ON factory.configuration_revisions TO factory_app;
GRANT SELECT, INSERT ON factory.configuration_revision_skills TO factory_app;
GRANT SELECT, INSERT ON factory.tasks TO factory_app;
GRANT UPDATE (version, current_revision_id, updated_at) ON factory.tasks TO factory_app;
GRANT SELECT, INSERT ON factory.task_revisions TO factory_app;
GRANT SELECT, INSERT ON factory.task_revision_milestones TO factory_app;
GRANT SELECT, INSERT ON factory.task_revision_units TO factory_app;
GRANT SELECT, INSERT ON factory.task_revision_unit_conditions TO factory_app;
GRANT SELECT, INSERT ON factory.task_revision_unit_checklist TO factory_app;
GRANT SELECT, INSERT ON factory.documents TO factory_app;
GRANT UPDATE (version, current_revision_id, retired_at, updated_at) ON factory.documents TO factory_app;
GRANT SELECT, INSERT ON factory.document_revisions TO factory_app;
GRANT SELECT, INSERT ON factory.messages TO factory_app;
GRANT USAGE, SELECT ON SEQUENCE factory.messages_sequence_seq TO factory_app;
GRANT SELECT, INSERT ON factory.artifact_publications TO factory_app;
GRANT SELECT, INSERT ON factory.artifact_acceptances TO factory_app;
GRANT SELECT, INSERT ON factory.artifact_consumptions TO factory_app;
GRANT SELECT, INSERT ON factory.artifact_acknowledgments TO factory_app;
GRANT SELECT, INSERT ON factory.handoffs TO factory_app;
GRANT UPDATE (version, current_revision_id, updated_at) ON factory.handoffs TO factory_app;
GRANT SELECT, INSERT ON factory.handoff_revisions TO factory_app;
GRANT SELECT, INSERT ON factory.handoff_revision_outputs TO factory_app;
GRANT SELECT, INSERT ON factory.context_links TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_bindings TO factory_app;
GRANT UPDATE (status, pending_profile_name, updated_at) ON factory.configuration_profile_bindings TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_managed_items TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_publications TO factory_app;
GRANT UPDATE (revision_id, status, confirmed_revision_id, confirmed_at, last_attempt_at, updated_at) ON factory.configuration_profile_publications TO factory_app;
REVOKE ALL PRIVILEGES ON factory.access_grants FROM factory_app;
```

The account-erasure deletion step does not use `factory_app`. Create a dedicated login role
`factory_eraser` with a generated password and no memberships, publish its **pooled TLS** connection
URL as `FACTORY_ERASE_DATABASE_URL` in Infisical Cloud EU, project `kilo`, production
`/workloads/web`, and apply these owner-scoped erasure privileges in `factory`. The erasure role can
read the tables it verifies and delete only the owner-scoped rows the deletion step removes; it
cannot insert or update, cannot read or delete `journal` audit rows, cannot delete
`attempt_instructions` pins, and never reaches `factory_migrations`:

```sql
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA factory FROM factory_eraser;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA factory FROM factory_eraser;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA factory FROM factory_eraser;
GRANT CONNECT ON DATABASE factory TO factory_eraser;
GRANT USAGE ON SCHEMA factory TO factory_eraser;
GRANT SELECT ON factory.access_grants, factory.artifact_acknowledgments, factory.artifact_acceptances, factory.artifact_consumptions, factory.artifact_publications, factory.attempt_instructions, factory.configuration_profile_bindings, factory.configuration_profile_managed_items, factory.configuration_profile_publications, factory.configuration_revision_skills, factory.configuration_revisions, factory.configurations, factory.content_versions, factory.context_links, factory.document_revisions, factory.documents, factory.handoff_revision_outputs, factory.handoff_revisions, factory.handoffs, factory.idempotency_records, factory.instruction_versions, factory.messages, factory.task_revision_milestones, factory.task_revision_unit_checklist, factory.task_revision_unit_conditions, factory.task_revision_units, factory.task_revisions, factory.tasks TO factory_eraser;
GRANT DELETE ON factory.access_grants, factory.artifact_acknowledgments, factory.artifact_acceptances, factory.artifact_consumptions, factory.artifact_publications, factory.configuration_profile_bindings, factory.configuration_profile_managed_items, factory.configuration_profile_publications, factory.configuration_revision_skills, factory.configuration_revisions, factory.configurations, factory.content_versions, factory.context_links, factory.document_revisions, factory.documents, factory.handoff_revision_outputs, factory.handoff_revisions, factory.handoffs, factory.idempotency_records, factory.instruction_versions, factory.messages, factory.task_revision_milestones, factory.task_revision_unit_checklist, factory.task_revision_unit_conditions, factory.task_revision_units, factory.task_revisions, factory.tasks TO factory_eraser;
REVOKE INSERT, UPDATE, DELETE ON factory.attempt_instructions FROM factory_eraser;
REVOKE ALL PRIVILEGES ON factory.journal FROM factory_eraser;
```

Check that `factory_app` can run the owner-scoped read/insert/state-update operations above and
cannot read or modify historical enrollment data, update or delete journal rows, change idempotency
request hashes or delete idempotency records, delete configurations or tasks, update or delete
configuration revisions/skills, task revisions, milestones, units, condition bindings or checklists,
delete documents or document revisions, or update document columns other than `version`,
`current_revision_id`, `retired_at` and `updated_at` (including `owner_id`, `task_id`, `unit_id`
or `name`), update configuration or task columns other than `version`, `current_revision_id` and
`updated_at`
(including `owner_id`), change a configuration or task owner, or change binding ownership, profile ID
or publication owner/revision links outside their allowed state columns, including via inherited
privileges. Never grant access to `factory_migrations`. Publish the **pooled TLS** runtime URL as `FACTORY_DATABASE_URL` and the dedicated erasure URL
as `FACTORY_ERASE_DATABASE_URL` in Infisical Cloud EU, project `kilo`, production
`/workloads/web`. Check the deployed
[Web STS policy](../services/sts/policy/web.yaml) and
[Web secret names](../apps/web/src/production-secret-names.ts). Never deploy the owner URL.

In the dedicated **Private** Vercel Blob store's **Projects** tab, connect only `kilocode-app`
Production with prefix `FACTORY_BLOB`. Confirm `FACTORY_BLOB_STORE_ID` and Vercel-managed OIDC
are available. Leave the static read-write token unchecked. Do not supply a static token, use
a default store, or expose either store to Preview, Development, or the AI gateway.

## Access and verification

1. As a Superadmin, open `/admin/admins`, verify the account, choose **Manage**, change only
   **KFactory access**, then **Save permissions** and complete step-up. No database access is
   needed. Check the roster, attributed account note and `admin.permissions.set` audit event.
   The affected user must sign in again. Permission changes work even if KFactory storage is down.
2. Only after rollout approval, set `FACTORY_ENABLED=true` in `kilocode-app` Production and
   redeploy. Both `VERCEL_ENV` and `VERCEL_TARGET_ENV` must be `production`. This switch does
   not launch work or alter GitHub access.
3. With a permitted active admin, check the account menu and `/kfactory`. For an approved synthetic
   ready version, check `/api/kfactory/instructions/<version-id>` from a browser session returns a
   private, no-store attachment. Do not record credentials, object URLs or content. The page does
   not create versions.
4. Without permission, including as a Superadmin or former tester, verify the item is hidden and
   direct page, API and download access is not found. Browser routes require a browser session;
   owner-scoped API paths accept browser sessions and personal bearer tokens bound to a verified
   active device session. Unmarked legacy bearer tokens, including organization KiloClaw runtime
   keys and previously issued unmarked workload credentials, are rejected along with delegated
   workers, service assertions, bot tokens, Cloud Agent scoped authorities and organization-bound
   sessions. Normal UTS browser sessions that carry the cookie generation binding are admitted;
   actual organization and delegation claims are rejected. Identity comes only from authentication;
   never accept owner or user IDs from bodies or query strings. Revoke via **Manage** and verify the
   next request cannot retrieve content, including with the old session. Recheck after sign-in.
   Removal of platform admin access also clears the permission.

## Owner-scoped personal API

The KFactory API prefix is `/api/kfactory`. Every request rechecks the switch, the active unblocked
platform admin's current `can_access_factory` permission on the primary and the resource owner.
Cross-owner, foreign or legacy unowned content returns 404 without revealing metadata. Personal
bearer admission requires a verified active device session; unmarked legacy bearer tokens are
rejected because organization KiloClaw provisioning and other workload issuers produce the same
shape. Responses are private, no-store downloads or JSON; provider URLs, object keys, payloads,
idempotency keys and credentials are never logged or returned. Configuration routes and payload
limits for task and profile consumers are documented in
[kfactory-configurations-api.md](kfactory-configurations-api.md); task routes are documented in
[kfactory-tasks-api.md](kfactory-tasks-api.md), task/unit document routes in
[kfactory-documents-api.md](kfactory-documents-api.md), task message routes in
[kfactory-messages-api.md](kfactory-messages-api.md), and artifact, handoff, discovery and
context-link routes in [kfactory-handoffs-api.md](kfactory-handoffs-api.md).

Example authenticated content read using a device-session personal bearer credential (replace the
placeholder and keep tokens out of prompts, logs, repository files and shell history):

```bash
curl --fail --silent --show-error \
  -H "Authorization: Bearer $FACTORY_DEVICE_TOKEN" \
  "https://app.kilo.ai/api/kfactory/content/<content-version-id>"
```

## Failure, rollback and cleanup

If verification fails, unset `FACTORY_ENABLED` and redeploy before rolling back. Confirm denial
and ordinary Cloud page health. Changing a Vercel setting alone does not change a deployed build.
Keep the additive migrations and stores intact. The workflow-defaults migration only adds the
nullable `configuration_revisions.workflow` column with its JSON-object check constraint; it never
rewrites existing revisions, leaves pre-extension rows `NULL`, and old releases ignore the column.
The profile-publication migration only adds separate profile binding, managed-identity and
publication tables without changing existing configuration revisions or Cloud profile content; old
releases ignore those tables. The task-documents migration only adds separate `documents` and
`document_revisions` tables plus nullable `journal.document_id` / `journal.document_revision_id`
attribution columns without changing existing task rows or revisions; old releases ignore those
tables and columns. The task-messages migration only adds a separate append-only `messages` table
without changing existing task, document or journal rows; old releases ignore the table. Rolling back to an older release keeps the column and its metadata;
revisions created with workflow defaults then behave as the legacy minimal default until the newer
release is deployed again. Never drop the column, profile tables or rewrite revision history as part
of rollback. Clear test permissions via **Manage** on the new release before reverting; an older
release cannot clear the bit on demotion. Keep KFactory off until the corrected gate is deployed and
approved accounts are reviewed again.

An unavailable primary, missing runtime secret, failed storage probe or missing managed identity
must not admit a request. Expect a hidden menu, a retry state or a failed download (503 for a
storage failure). Check Web STS, the dedicated role and the private store binding; never fall back
to shared storage. Remove test access after verification. For failed instruction, content or
document uploads, the `cleanAbandonedKFactoryInstructions` and `cleanAbandonedKFactoryContent` helpers
process up to 25 pending or abandoned versions older than one hour per call. Retry failed cleanup;
never delete ready or pinned objects (including any `document_revisions.content_id` or
`messages.body_content_id` target), the journal, the migration ledger or historical enrollment data
as part of rollback.

## Retention, legacy data and account cleanup

- `factory.access_grants` is historical enrollment only and is never read for authorization. Do not
  delete it as part of rollback and do not backfill ownership from it or from tester notes. Cloud
  account erasure removes only the owner's enrollment row through `factory_eraser`.
- Legacy `instruction_versions` and `journal` rows with `owner_id IS NULL` have no proven owner and
  are denied to every owner. Keep their ready rows, historical audit and pins (`attempt_instructions`);
  never guess an owner. Unpinned legacy `pending`/`abandoned` uploads remain eligible for the bounded
  abandoned-upload cleanup. Ready content versions and pinned instruction versions stay while
  referenced by revisions or attempt history. Idempotency records retain only a canonical request
  hash and the committed response; they contain no raw request payload and are never logged.
- Cloud account deletion does not cascade into the isolated KFactory database because there are no
  cross-database foreign keys or shared storage connections. The `factory_data` deletion step uses
  the dedicated `factory_eraser` connection (`FACTORY_ERASE_DATABASE_URL`) and the opaque Kilo user
  ID. In bounded, resumable batches it removes the owner's profile publication state
  (`configuration_profile_publications`), managed profile identities
  (`configuration_profile_managed_items`), profile bindings (`configuration_profile_bindings`),
  task-owned append-only artifact, handoff, context-link, message and document rows in dependency
  order (replies before thread roots, `document_revisions` before `documents`,
  `handoff_revision_outputs` and `handoff_revisions` before `handoffs`, artifact
  acknowledgments/consumptions/acceptances before `artifact_publications`), then the owner's task
  rows in dependency order — `task_revision_unit_checklist` and
  `task_revision_unit_conditions` first, then `task_revision_units`, then
  `task_revision_milestones`, then `task_revisions`, then `tasks` — then the owner's configuration
  rows in dependency order — `configuration_revision_skills` first, then `configuration_revisions`,
  then `configurations` — inside transactions that satisfy the deferred current-revision constraints
  at commit. It deletes owner-scoped `content_versions`, `instruction_versions` and their Blob
  objects only after verifying they are unreferenced across all referencing tables; `attempt_instructions`
  pins and pinned `instruction_versions` with their Blob objects are preserved. It finally deletes the
  owner's `idempotency_records` and `access_grants` row in bounded batches. Deleting KFactory
  bindings/identities does not delete Cloud Agent profiles or their content; use the Cloud profile
  deletion path separately for the bound personal profile IDs. Workflow definitions are JSONB
  metadata on their `configuration_revisions` rows and have no separate Blob object; removing the
  owner's revision rows removes them with the rest of the history. For `content_versions`, deleting
  an owner's configuration revision/skill rows, task revision rows and document revision rows
  removes their FK references; also verify no retained `configuration_revisions.prompt_content_id`,
  `configuration_revision_skills.content_id`, `task_revisions.prompt_content_id`,
  `task_revision_milestones.plan_content_id`,
  `task_revision_milestones.exit_criteria_content_id`,
  `task_revision_units.description_content_id`,
  `task_revision_unit_checklist.label_content_id`, `document_revisions.content_id`,
  `messages.body_content_id`, `handoff_revisions.summary_content_id`,
  `handoff_revisions.notes_content_id`, or `attempt_instructions` row references the content or
  instruction version before deleting a row or Blob object. For `instruction_versions`, "not pinned"
  means no `attempt_instructions` row references the version. Preserve journal audit rows (metadata
  only, no payload text, workflow content or provider URLs) and pinned instruction history. Re-run
  the step and verify remaining references. Never infer ownership for legacy rows.
