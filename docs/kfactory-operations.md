# KFactory operations

Use this runbook for the Personal `/kfactory` viewer, the organization
`/organizations/{id}/kfactory` viewer and the workspace-scoped `/api/kfactory` API on
`kilocode-app` **Production only**. Cloud controls admission. The separate Neon database and private
Blob store hold KFactory data, not permissions. Access does not establish ownership of an
instruction or authorize dispatch. Browser pages require a human browser session; API paths accept
browser sessions or device-session bearer tokens and resolve the workspace from the request scope
(omitted `X-KiloCode-OrganizationId` for Personal, an explicit canonical lowercase organization
UUID for an organization). The exception is `GET /api/kfactory/instructions/<version-id>`, which is
browser-session only and rejects device-session bearer tokens with the same non-disclosing `404`.
Do not record credentials, object URLs, caller keys or content.

## Rollout

KFactory has no feature switch: on `kilocode-app` Production the viewers and workspace-scoped API
are enabled for any active, unblocked user holding the **KFactory access** (`can_access_factory`)
grant, subject to storage availability. One grant covers the user's enabled Personal account and
every organization where they have an active membership; it does not grant organization membership
or platform admin access. The grant is decoupled from `is_admin`: the `can_access_factory` column
defaults to false, existing grants persist through migration and admin demotion, blocked or deleted
accounts are denied, and there is no implicit self-service access. Do not backfill from historical
records or promote anyone to enroll them.

1. Apply pending KFactory migrations to the dedicated database before deploying a release that
   needs them (see Dedicated storage). `0014_idempotency_actor_scope` adds an additive
   `idempotency_records.actor_id` column (constant default) without rebuilding the existing
   `(owner_id, scope, key)` primary key or taking an `ACCESS EXCLUSIVE` index-build lock; the stored
   scope key includes an actor hash so replay lookup is isolated by workspace, actor and operation.
   `0015_erase_owner_data_legacy_scope` replaces `factory.erase_owner_data(text)` so its legacy
   bare-actor predicate only removes ownerless Personal journal rows (`owner_id IS NULL`) and leaves
   shared organization journal rows attributed to the deleted actor intact. No new table or column
   grant is needed beyond the existing `SELECT, INSERT, UPDATE (response)` idempotency grants.
2. Use **Deploy to Production** for the shared Cloud migration that drops only
   `kilocode_users_can_access_factory_requires_admin_check` and for the new grant-management UI.
   Wait for its database gate before promoting code.
3. Verify the storage configuration below, then grant access only to approved accounts through the
   `/admin/admins` **KFactory access** card on the new release. Never enable an old grant reader.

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
wait for it to finish before retrying. Reapplying a completed migration is safe. Because KFactory
is always enabled on confirmed Production, apply pending migrations before deploying a release
that requires them, during a low-traffic period: the transactional migrator builds indexes and
validates check constraints on the existing historical `journal` and `instruction_versions`
tables under table locks. Migrations `0014` and `0015` do not rewrite or rebuild KFactory row
tables: `0014` adds the constant-default column under a brief metadata-only `ACCESS EXCLUSIVE`
lock on `idempotency_records` bounded by the migrator's 5s `lock_timeout`, and `0015` replaces only
the erasure function body.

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
GRANT SELECT, INSERT ON factory.manual_assertions TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_bindings TO factory_app;
GRANT UPDATE (status, pending_profile_name, updated_at) ON factory.configuration_profile_bindings TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_managed_items TO factory_app;
GRANT SELECT, INSERT, DELETE ON factory.configuration_profile_publications TO factory_app;
GRANT UPDATE (revision_id, status, confirmed_revision_id, confirmed_at, last_attempt_at, updated_at) ON factory.configuration_profile_publications TO factory_app;
REVOKE ALL PRIVILEGES ON factory.access_grants FROM factory_app;
GRANT EXECUTE ON FUNCTION factory.erase_owner_data(text) TO factory_app;
```

Check that `factory_app` can run the workspace-scoped read/insert/state-update operations above and
cannot read or modify historical enrollment data, update or delete journal rows or manual assertions, change idempotency
request hashes or delete idempotency records, delete configurations or tasks, update or delete
configuration revisions/skills, task revisions, milestones, units, condition bindings or checklists,
delete documents or document revisions, or update document columns other than `version`,
`current_revision_id`, `retired_at` and `updated_at` (including `owner_id`, `task_id`, `unit_id`
or `name`), update configuration or task columns other than `version`, `current_revision_id` and
`updated_at`
(including `owner_id`), change a configuration or task owner, or change binding ownership, profile ID
or publication owner/revision links outside their allowed state columns, including via inherited
privileges. `factory_app` may only execute the workspace-scoped `factory.erase_owner_data(text)`
function; direct table deletes stay denied except for the existing cleanup grants on
`instruction_versions`, `content_versions`, `configuration_profile_bindings`,
`configuration_profile_managed_items`, and `configuration_profile_publications`. Never grant
access to `factory_migrations`. Publish the
**pooled TLS** runtime URL as `FACTORY_DATABASE_URL` in
Infisical Cloud EU, project `kilo`, production `/workloads/web`. Check the deployed
[Web STS policy](../services/sts/policy/web.yaml) and
[Web secret names](../apps/web/src/production-secret-names.ts). Never deploy the owner URL.

In the dedicated **Private** Vercel Blob store's **Projects** tab, connect only `kilocode-app`
Production with prefix `FACTORY_BLOB`. Confirm `FACTORY_BLOB_STORE_ID` and Vercel-managed OIDC
are available. Leave the static read-write token unchecked. Do not supply a static token, use
a default store, or expose either store to Preview, Development, or the AI gateway.

## Access and verification

1. As a Superadmin, open `/admin/admins`, find the **KFactory access** card, search for any user
   (email, name or user id), choose **Grant KFactory access** or **Revoke KFactory access**, confirm,
   and complete step-up. The target does not need to be a platform admin and is never promoted.
   No database access is needed. Check the roster result, the attributed `user_admin_notes` entry
   (`Granted KFactory access.` / `Revoked KFactory access.`) and the
   `admin.kfactory_access.set` audit event. Changing the grant rotates the target's session and API
   peppers, revokes device sessions and ends authority outbox sessions; the affected user must sign
   in again. Grant and revoke also work through **Manage → KFactory access** for existing admins
   (`admin.permissions.set` audit); permission changes work even if KFactory storage is down.
   Demoting a platform admin preserves an existing KFactory grant.
2. With a permitted non-admin active member, verify the single **KFactory** link appears immediately
   after **Cloud Agent** in the main Personal sidebar (`/kfactory`) and in each organization sidebar
   (`/organizations/{id}/kfactory`), including collapsed and mobile navigation. It is absent from
   the profile popup and footer routes. Admission requires a confirmed Production deployment
   (`VERCEL_ENV` and `VERCEL_TARGET_ENV` both `production`) or local development (the Vercel runtime
   marker is unset and deployment labels are unset or `development`, with `NODE_ENV` not
   `production`); other non-production labels or an unlabeled production build fail closed. There is
   no environment switch. For an approved synthetic ready version, verify
   `/api/kfactory/instructions/<version-id>` from a browser session returns a private, no-store
   attachment; the route is browser-session only and returns `404` for device-session bearer tokens.
   Do not record credentials, object URLs or content. The page does not create versions.
3. Verify workspace scope: Personal API calls omit `X-KiloCode-OrganizationId` and resolve to
   `user:<caller id>`; organization calls send the canonical lowercase UUID header on every request,
   list cursor, download and idempotent retry and resolve to `org:<organization id>`. Organization
   calls require live active membership (any role, including inherited parent access), must match
   any signed organization binding, and enforce the organization's live SSO policy against the
   credential's verified SSO provenance (device bearer credentials without SSO proof and browser
   sessions without matching SSO provenance are refused closed). Adding a task in one workspace never appears in the other; a
   cross-workspace task, document, message, handoff, download or artifact ID returns `404` without
   falling back to Personal. Removing membership removes only that organization's access and keeps
   its data; re-adding membership restores access. Revoking `can_access_factory` denies Personal and
   every organization immediately, including old and fresh credentials. Browser routes require a
   browser session; API paths accept browser sessions and device-session bearer tokens. Unmarked
   legacy bearer tokens, including organization KiloClaw runtime keys and previously issued unmarked
   workload credentials, are rejected along with delegated workers, service assertions, bot tokens,
   Cloud Agent scoped authorities and proxied runtime credentials. Normal UTS browser sessions that
   carry the cookie generation binding are admitted. Identity and workspace scope come only from
   authentication and the explicit scope selection; never accept owner, actor, user or organization
   IDs from bodies, query strings or route-free headers that did not match a live membership.
4. Verify profile scope: in Personal, configurations can bind/publish a personal Cloud Agent
   profile; in organization scope those endpoints return `409 profile_personal_only` (including
   idempotent replays) and configuration reads expose no profile binding metadata.
5. Without permission, including as a Superadmin or former tester, verify the sidebar item is
   hidden in both Personal and organization sidebars and direct page, API and download access is not
   found. Invalid, duplicated, uppercase/non-canonical, mismatched or foreign `X-KiloCode-OrganizationId`
   headers and invalid or missing required scope for a bound credential return a non-disclosing `404`.
   Revoke via the KFactory access card and verify the next request cannot retrieve content, including
   with the old session. Recheck after sign-in.

## Read-only viewer

`/kfactory` (Personal) and `/organizations/{id}/kfactory` (organization) are the workspace-scoped
Production viewers for persisted KFactory work. They reuse the same browser-session admission,
live membership check and workspace-authorized reads as the API, and render no create, edit,
transition, dispatch or Cloud Agent controls. The single **KFactory** sidebar item appears
immediately after **Cloud Agent** and stays hidden for denied, non-member or unavailable admission
(collapsed and mobile included); direct links return a generic 404, unavailable retry state or
scoped stale notice without revealing foreign content, object keys or provider URLs. Viewer links,
refresh, history and pagination stay within the active `/kfactory` or
`/organizations/{id}/kfactory` base path; switching account, workspace or revocation discards
stale access-cache reads and stale URLs show a scoped stale notice.

Select a task or milestone in the explorer. **Documents** groups that scope's logical file paths into
folders. Omit both scope IDs when creating a task file; set `milestoneId` for a milestone file or
`unitId` for a unit file. Select a file for its text or image preview and version history. **Tasks** lists all units
for the task, or just that milestone's units; the **Diagram** view shows dependencies, marking direct
prerequisites outside the selected milestone. Select a unit in either view to inspect its checklist,
files and transition evidence. Task execution also exposes publications with consumer drift, handoffs,
messages and the paged journal. Profile, document, handoff, message and version selections use validated query parameters on the
active workspace route; saved text is loaded only for the selected item or immutable version.
Use **Refresh** after API changes to re-read fresh workspace-scoped data. Markdown documents render
with raw HTML disabled; links are restricted to safe HTTP(S) destinations, and images are rendered
inline only when they resolve to KFactory image documents in the workspace. External or `data:`
images are never fetched automatically and render only as links or labels. Other saved text is
rendered inertly as text, never as HTML or links. Viewer reads perform no writes, do not append
journal entries and do not mutate idempotency or content state. Keep the
account permission flow above for grant and revocation; the viewer adds no alternative
authorization path.

The viewer leads with the reader journey without chat history: the work-unit list names the
prerequisite each waiting unit depends on, unit and task readiness lead with the human waiting
reason and link expected/current state and condition detail, assertion decisions show their
simulated environment and build, message detail links the reply parent and other thread messages
on the loaded page, activity disclosures show loaded counts and the active message filter, and
timestamps use readable UTC values with the exact ISO value in the `time` attribute and title.
View changes report an accessible loading status, a failed read shows a distinct retry state
instead of the unavailable or empty state, and empty workspaces explain how plans appear through
the API.

## Workspace-scoped API

The KFactory API prefix is `/api/kfactory`. Every request rechecks the active unblocked account's
current `can_access_factory` grant on the primary, any signed organization binding, live effective
organization membership when an organization is selected, and the workspace owner. Workspace
ownership is `user:<caller id>` for Personal (no `X-KiloCode-OrganizationId` header) and
`org:<organization id>` for an organization (explicit canonical lowercase header); the acting user
id stays separate for authorship, assertions, receipts and journal entries. Cross-workspace, foreign
or legacy unowned content returns 404 without revealing metadata. A malformed, duplicated,
mismatched, foreign or missing required scope returns the same 404 and never falls back to Personal.
Device-session bearer admission requires a verified active device session; unmarked legacy bearer
tokens are rejected because organization KiloClaw provisioning and other workload issuers produce
the same shape. Relative download links returned by the API require the same scope header on the
follow-up request. Idempotency records are scoped by workspace, authenticated actor, operation and
key. Responses are private, no-store downloads or JSON; provider URLs, object keys, payloads,
idempotency keys and credentials are never logged or returned. Configuration routes and payload
limits for task and profile consumers are documented in
[kfactory-configurations-api.md](kfactory-configurations-api.md); task routes are documented in
[kfactory-tasks-api.md](kfactory-tasks-api.md), task/milestone/unit document routes in
[kfactory-documents-api.md](kfactory-documents-api.md), task message routes in
[kfactory-messages-api.md](kfactory-messages-api.md), task/unit transition and assertion routes in
[kfactory-transitions-api.md](kfactory-transitions-api.md), and artifact, handoff, discovery and
context-link routes in [kfactory-handoffs-api.md](kfactory-handoffs-api.md). The versioned local
planning skill, editable starter prompt and reproducible local workflow examples are published in
[kfactory-skills/README.md](kfactory-skills/README.md) and
[kfactory-local-planning.md](kfactory-local-planning.md).

Example authenticated content reads using a device-session bearer credential (replace the
placeholder and keep tokens out of prompts, logs, repository files and shell history). Omit the
organization header for Personal; send the canonical lowercase organization UUID for an
organization on every call:

```bash
# Personal workspace
curl --fail --silent --show-error \
  -H "Authorization: Bearer $FACTORY_DEVICE_TOKEN" \
  "https://app.kilo.ai/api/kfactory/content/<content-version-id>"

# Organization workspace
curl --fail --silent --show-error \
  -H "Authorization: Bearer $FACTORY_DEVICE_TOKEN" \
  -H "X-KiloCode-OrganizationId: $FACTORY_ORGANIZATION_ID" \
  "https://app.kilo.ai/api/kfactory/content/<content-version-id>"
```

## Failure, rollback and cleanup

If verification fails, revoke the test permissions through the KFactory access card or **Manage**,
or roll back to the previous release, then confirm denial and ordinary Cloud page health. The shared
Cloud migration removes only `kilocode_users_can_access_factory_requires_admin_check`; never restore
the constraint on rollback because existing non-admin grants must persist. Apply
`0011_milestone_documents_factory_api.sql` to the dedicated database before deploying any release
that includes it. The migration adds `documents.milestone_id`, and document queries select or write
it, so an older schema fails KFactory document routes with KFactory unavailable even when no
milestone file is read or written. Once any milestone file exists, do not serve older releases
that interpret a null `unit_id` as task scope. Do not drop or rewrite the file scopes when rolling
back.
Keep the additive migrations and stores intact. The workflow-defaults migration only adds the
nullable `configuration_revisions.workflow` column with its JSON-object check constraint; it never
rewrites existing revisions, leaves pre-extension rows `NULL`, and old releases ignore the column.
The profile-publication migration only adds separate profile binding, managed-identity and
publication tables without changing existing configuration revisions or Cloud profile content; old
releases ignore those tables. The `0014_idempotency_actor_scope` migration only adds
`idempotency_records.actor_id` (default empty) without rebuilding the existing
`(owner_id, scope, key)` primary key; actor isolation is encoded in the stored scope key hash
suffix, so the additive migration takes no table rewrite lock. Never drop the column or old legacy
rows on rollback. Older releases ignore `actor_id` and query plain scope values, so new
actor-scoped idempotency keys are invisible to old code (in-flight retries may re-execute under old
code); prefer rolling forward or temporarily draining writers. `0015_erase_owner_data_legacy_scope`
replaces only the erasure function body and is schema-compatible on rollback. The workflow-transitions migration only adds defaulted task state and
unit instance version columns, optional journal transition/assertion fields and a separate
append-only `manual_assertions` planning table; it backfills task state from each pinned workflow's
initial state without rewriting existing task revisions, and old releases ignore the new columns and
table. Because older releases omit `task_state` and therefore write its `'open'` default even for
tasks pinned to custom workflows, task and transition reads resolve a task state not declared by the
pinned task machine to that machine's initial state. Do not rewrite or drop the column on rollback.
The task-documents migration only adds separate `documents` and
`document_revisions` tables plus nullable `journal.document_id` / `journal.document_revision_id`
attribution columns without changing existing task rows or revisions; old releases ignore those
tables and columns. The task-messages migration only adds a separate append-only `messages` table
without changing existing task, document or journal rows; old releases ignore the table. Rolling back to an older release keeps the column and its metadata;
revisions created with workflow defaults then behave as the legacy minimal default until the newer
release is deployed again. Never drop the column, profile tables or rewrite revision history as part
of rollback. Clear test permissions via **Manage** on the new release before reverting; an older
release cannot clear the bit on demotion. Revoke test permissions via **Manage** until the
corrected gate is deployed and approved accounts are reviewed again.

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
  delete it as part of rollback and do not backfill ownership from it or from tester notes. Account
  deletion handles workspace-scoped `access_grants` through `factory.erase_owner_data`.
- Legacy `instruction_versions` and `journal` rows with `owner_id IS NULL` have no proven owner and
  are denied to every owner. Keep their ready rows, historical audit (except user-attributed journal
  rows removed by account erasure below) and pins (`attempt_instructions`); never guess an owner.
  Unpinned legacy `pending`/`abandoned` uploads remain eligible for the bounded
  abandoned-upload cleanup. Ready content versions and pinned instruction versions stay while
  referenced by revisions or attempt history, until the owning account is erased through the
  deletion queue. Idempotency records retain only a canonical request hash and the committed
  response; they contain no raw request body and are never logged.
- Cloud account deletion runs the `kfactory_data` deletion-queue step, which reads
  `FACTORY_DATABASE_URL` so accounts are purged; missing configuration fails closed in production
  or when KFactory is provisioned. The step deletes private Blob objects referenced by
  `content_versions` and `instruction_versions` for both `owner_id = 'user:<kilo user id>'` and its
  legacy PoC bare owner `<kilo user id>`, then calls `factory.erase_owner_data(text)` for each owner
  id. The `SECURITY DEFINER`
  function deletes each workspace's rows across the `factory` schema in one transaction—profile
  bindings/publications/managed items, planning assertions, messages, artifacts, handoffs, context
  links, tasks/revisions/milestones/units/conditions/checklists, documents/revisions,
  configurations/revisions/skills, content and instruction versions with their pins, idempotency
  records, owner- or user-attributed journal rows, and historical `access_grants`—without touching
  other workspaces' rows. Organization history keeps the deleted user's opaque actor id in shared
  organization journal and authorship rows, matching Cloud's anonymization policy for shared audit
  records; Personal rows and Personal journal attribution are erased. `factory.erase_owner_data`
  deletes legacy `owner_id IS NULL` journal rows and historical `access_grants` only for the bare
  user id, preserving shared organization journal rows where the deleted user was the actor.
  Legacy bare-owner rows are not read by the prefixed
  workspace resolvers and have no bare-ID fallback; they are never treated as organization data.
  Deleting Blob objects before database rows leaves rows intact for retry when storage fails and
  never orphans private objects. Deleting KFactory bindings/identities does not delete Cloud Agent
  profiles or their content; use the Cloud profile deletion path separately for the bound personal
  profile IDs. Workflow definitions are JSONB metadata on their `configuration_revisions` rows and
  have no separate Blob object. Preserve legacy `owner_id IS NULL` instruction and unattributed
  journal rows and never infer ownership for them. If an operator ever needs to verify manual
  cleanup, use the same function only after confirming the owner's Blob objects are gone.
- Organization deletion (`markOrganizationAsDeleted`, including SCIM retirement) atomically enqueues
  one durable `external_side_effect_outbox` row with operation `purge_kfactory_organization`, a
  deterministic `invitation_id` derived from the organization UUID, and payload
  `{ "organizationId": "<uuid>" }`. Access is denied immediately because deleted organizations have no
  live membership. The existing `/api/cron/dispatch-invite-email-outbox` cron drains it with
  claim/reclaim fencing and retry until `eraseKFactoryOrganizationWorkspace` removes only
  `org:<organization id>` Blobs through `listKFactoryOwnerBlobBatch` and the private Blob store and
  then calls `eraseKFactoryOwnerData` to delete only that workspace's rows; `eraseKFactoryOwnerData`
  itself only invokes the database erasure function. Failures back off and are rearmed, malformed
  payloads fail closed, and deadlines release each remaining claim without consuming an attempt.
  Organization cleanup never deletes Personal rows or another organization's rows.

## Operator handoff checklist

Run this checklist on the deployment that includes this change; it is manual and no production
write is performed by the implementation PR itself.

1. **Apply the dedicated database migration** before the release needs it (use the direct owner URL
   only for this command, then clear it):
   ```bash
   FACTORY_MIGRATION_DATABASE_URL="<direct-owner-url>" \
     pnpm --filter web kfactory:migrate --apply
   ```
   Verify the ledger and new column/key with the operator read role:
   ```sql
   -- Expected 16 rows (migrations 0000 through 0015) in a fully migrated environment.
   SELECT count(*) AS applied_migrations FROM factory_migrations.__drizzle_migrations;

   SELECT column_name, is_nullable, column_default
   FROM information_schema.columns
   WHERE table_schema = 'factory' AND table_name = 'idempotency_records'
     AND column_name = 'actor_id';

   SELECT conname, pg_get_constraintdef(oid)
   FROM pg_constraint
   WHERE conrelid = 'factory.idempotency_records'::regclass AND contype = 'p';
   -- Expected primary key remains (owner_id, scope, key); actor isolation is in the stored scope key.
   ```
2. **Deploy the shared Cloud migration** (generated tag `0596_drop_kfactory_admin_check`) through
   **Deploy to Production** and wait for the database gate. Verify the constraint is gone and
   existing grants were preserved:
   ```sql
   SELECT conname FROM pg_constraint
   WHERE conrelid = 'public.kilocode_users'::regclass
     AND conname = 'kilocode_users_can_access_factory_requires_admin_check';

   SELECT count(*) FILTER (WHERE can_access_factory) AS granted,
          count(*) FILTER (WHERE can_access_factory AND NOT is_admin) AS granted_non_admins
   FROM public.kilocode_users;
   ```
3. **Grant/revoke through `/admin/admins` KFactory access card** for each approved user (search,
   grant/revoke, step-up, verify note + `admin.kfactory_access.set` audit + pepper rotation). Prefer
   the UI because it records audit, notes and invalidates sessions. Current-schema break-glass SQL
   (rotate peppers explicitly and note that this bypasses audit notes; only use if the UI is
   unavailable):
   ```sql
   -- Grant (replace target email)
   UPDATE public.kilocode_users
   SET can_access_factory = true,
       web_session_pepper = gen_random_uuid()::text,
       api_token_pepper = gen_random_uuid()::text
   WHERE google_user_email = 'person@example.com';

   -- Revoke (replace target email)
   UPDATE public.kilocode_users
   SET can_access_factory = false,
       web_session_pepper = gen_random_uuid()::text,
       api_token_pepper = gen_random_uuid()::text
   WHERE google_user_email = 'person@example.com';

   -- Current active grants
   SELECT id, google_user_email, is_admin, can_access_factory, blocked_at
   FROM public.kilocode_users
   WHERE can_access_factory
   ORDER BY google_user_email;
   ```
   The break-glass `UPDATE` rotates only peppers. It does not revoke device sessions, deny pending
   or approved device auth requests, delete native keys/handoff tokens, clear passkey ceremonies or
   enqueue UTS authority `end-browser-sessions`/`revoke-api-credentials` events. Immediately complete
   the same session invalidation `revokeUserSessions` performs for the target account (replace
   `<kilo-user-id>`); prefer the audited UI whenever available:
   ```sql
   UPDATE public.session_step_up_proofs
   SET revoked_at = now(), revoked_reason = 'staff_pepper_rotation'
   WHERE kilo_user_id = '<kilo-user-id>' AND revoked_at IS NULL;

   UPDATE public.device_auth_requests
   SET status = 'denied', updated_at = now()
   WHERE kilo_user_id = '<kilo-user-id>' AND status IN ('pending', 'approved');

   UPDATE public.device_sessions
   SET revoked_at = now(), revoked_reason = 'staff_pepper_rotation'
   WHERE kilo_user_id = '<kilo-user-id>' AND revoked_at IS NULL;

   DELETE FROM public.device_refresh_tokens
   WHERE device_session_id IN (
     SELECT id FROM public.device_sessions WHERE kilo_user_id = '<kilo-user-id>'
   ) AND consumed_at IS NULL;

   DELETE FROM public.native_attested_keys WHERE kilo_user_id = '<kilo-user-id>';
   DELETE FROM public.app_shell_handoff_tokens
   WHERE kilo_user_id = '<kilo-user-id>' AND consumed_at IS NULL;
   DELETE FROM public.user_push_tokens WHERE user_id = '<kilo-user-id>' AND uts_sid IS NULL;
   DELETE FROM public.user_activity_tokens
   WHERE user_id = '<kilo-user-id>'
     AND uts_sid IS NULL AND grant_id IS NULL AND retired_at IS NULL;
   DELETE FROM public.passkey_challenges
   WHERE kilo_user_id = '<kilo-user-id>' AND consumed_at IS NULL;
   DELETE FROM public.passkey_sign_in_tickets
   WHERE kilo_user_id = '<kilo-user-id>' AND consumed_at IS NULL;
   DELETE FROM public.passkey_management_authorizations
   WHERE kilo_user_id = '<kilo-user-id>' AND consumed_at IS NULL;
   DELETE FROM public.web_browser_continuations WHERE user_id = '<kilo-user-id>';
   ```
   Do not repeat the KFactory access action to trigger outbox events: once the break-glass `UPDATE`
   has set `can_access_factory` to the requested value, `setKFactoryAccess` is a no-op and sends no
   authority events. Instead use the audited user-admin **Sign out browser sessions** and
   **Reset API key** actions (or the canonical UTS sign-out/operator tooling) so UTS browser/API
   authority sessions receive the same outbox revocation events, then verify old browser, API and
   device credentials fail before restoring service.
4. **Verify routing and cleanup queries** with the operator read role:
   ```sql
   -- Live organization memberships for a granted non-admin
   SELECT m.organization_id, m.role, o.deleted_at
   FROM public.organization_memberships m
   JOIN public.organizations o ON o.id = m.organization_id
   WHERE m.kilo_user_id = '<kilo-user-id>'
   ORDER BY m.organization_id;

   -- Pending organization KFactory purges (should drain to zero after the cron runs)
   SELECT id, status, attempts, next_attempt_at,
          payload->>'organizationId' AS organization_id
   FROM public.external_side_effect_outbox
   WHERE operation = 'purge_kfactory_organization'
   ORDER BY created_at;

   -- Workspace ownership sanity (dedicated factory database)
   SELECT owner_id, count(*) AS tasks
   FROM factory.tasks
   GROUP BY owner_id
   HAVING owner_id !~ '^(user|org):'
   LIMIT 20;
   ```
5. **Rollback steps**: if verification fails, revoke test grants through the KFactory access card or
   SQL above, then roll back Web to the previous release without dropping KFactory tables/columns or
   restoring the admin check constraint. `0014_idempotency_actor_scope` is additive without a
   table-rewrite lock; do not roll back while retries are in flight (older code ignores `actor_id`
   and queries plain scope values), and roll forward or temporarily revoke access instead.
   Confirm personal and organization sidebars hide KFactory for denied users, direct pages return
   non-disclosing 404/503 states, ordinary Cloud pages remain usable, and a deleted organization's
   `purge_kfactory_organization` outbox row drains. Never roll back by deleting historical rows,
   `factory.access_grants`, or ready content.

## M0 Production proof

The M0 Production proof is a repeatable deployed smoke harness plus actual local AI sessions. It
proves with disposable data that local AI changes survive in the dedicated private stores and are
independently visible in the read-only viewer on `kilocode-app` Production. Dispatch stays off for
the whole proof.

### Prerequisites and disposable setup

- Production is wired as described in [Dedicated storage](#dedicated-storage): dedicated Neon
  `factory` database with the migration ledger applied (16 migrations, `0000`–`0015`), limited pooled
  runtime grants for Web via STS, and the dedicated private Vercel Blob store with managed OIDC.
  Non-Production and gateway access stay denied and missing configuration never falls back.
- The operator confirms `kilocode-app` Production is the only target and records the promoted
  deployment commit and migration ledger count in `KFACTORY_M0_DEPLOYMENT_SHA` and
  `KFACTORY_M0_SCHEMA_MIGRATIONS`.
- Prepare disposable identities and workspaces, approved by the operator:
  - organization X and organization Y with distinct disposable data seeded in Y;
  - user A: granted non-admin member of both X and Y, with a dedicated Personal profile;
  - user B: granted teammate and member of X only, with a separate Personal profile;
  - an ungranted member of X (no KFactory grant);
  - a Superadmin for audited grant and revocation through Superadmin user management;
  - a dedicated Personal Cloud profile that is not bound to any configuration for the "connect"
    binding path (`KFACTORY_M0_CONNECT_PROFILE_ID`).
- Create a device-session bearer token for A, B and the ungranted member through the supported
  device authorization flow. Store tokens only in local secret storage or environment variables
  (`*_FILE` variants are read from disk and never logged). Never commit tokens, browser storage
  state files or exported cookies.
- Export signed-in browser storage states for A, B, the ungranted member and, if used, the
  Superadmin. A storage state file is only a local path input for Playwright; it must live outside
  the repository.
- Keep workers, Cloud Agent sessions, repository authorization, GitHub fixtures and delivery smoke
  out of this proof. All seeded content is disposable synthetic text.

### Harness layout

- API, verification and local-AI phases: `apps/web/src/lib/kfactory/m0-smoke/` and CLI
  `apps/web/src/scripts/kfactory-m0-smoke.ts`.
- Browser phase: `apps/web/tests/kfactory-m0-smoke/m0-smoke.spec.ts` with
  `playwright.kfactory-m0-smoke.config.ts`. The local deterministic counterpart runs the same
  browser checks against the viewer fixture with
  `playwright.kfactory-m0-smoke-local.config.ts`.
- Private run state and comparison content stay in gitignored
  `test-results/kfactory-m0-smoke/` (`state.json`, `local-ai/`, `browser/`). Shareable evidence is
  `evidence.json` and `evidence.md`; those never contain content, tokens, cookies, headers, Blob
  keys or URLs with credentials.

### Environment variables

| Variable | Purpose |
|:---|:---|
| `KFACTORY_M0_BASE_URL` | Target base URL, default `https://app.kilo.ai`. |
| `KFACTORY_M0_ORG_X_ID`, `KFACTORY_M0_ORG_Y_ID` | Canonical organization UUIDs for X and Y. |
| `KFACTORY_M0_TOKEN_{A,B,UNGRANTED}` | Device-session bearer tokens (or `*_FILE` paths). |
| `KFACTORY_M0_TOKEN_A_FRESH` | Fresh A device-session token obtained after grant revocation (or `_FILE`). |
| `KFACTORY_M0_CONNECT_PROFILE_ID` | Existing dedicated Personal profile UUID for the connect binding path. |
| `KFACTORY_M0_DEPLOYMENT_SHA`, `KFACTORY_M0_SCHEMA_MIGRATIONS` | Operator-confirmed deployment commit and migration ledger count. |
| `KFACTORY_M0_STORAGE_{A,B,UNGRANTED,SUPERADMIN}_FILE` | Local Playwright storage state paths for the browser phase. |
| `KFACTORY_M0_REPORT_DIR` | Base state/evidence directory, default `test-results/kfactory-m0-smoke`. |
| `KFACTORY_M0_LOCAL_AI_MODEL` | Optional model argument (`provider/model`) for local AI sessions. |
| `KFACTORY_M0_LOCAL_AI_COMMAND` | Local AI CLI, default `kilo`. |

### Proof sequence

1. Run the API matrix and record versions:
   ```bash
   pnpm --filter web kfactory:m0-smoke -- api
   ```
   This creates the disposable configurations, profiles, quick/structured/simulation tasks,
   documents, publications, consumer pins, assertions, handoffs, messages, context links and
   journal entries for A/B in Personal, org X and org Y sentinels. Every organization call sends
   an explicit canonical `X-KiloCode-OrganizationId`; Personal calls omit it. The matrix covers
   byte-for-byte revision history and downloads, profile create/connect/publish/update and replay
   without duplicates, non-mutating previews, stale/conflict/idempotency-key isolation across
   actors and scopes, concurrent races, cross-workspace and ungranted denials, simulated
   deployment assertions and withdrawal, contract drift and revalidation, the join, and final
   handoffs. It also records the operator follow-ups for membership removal and grant revocation.
2. Run the independent fresh-session readback:
   ```bash
   pnpm --filter web kfactory:m0-smoke -- verify
   ```
   A fresh process reloads the manifest and re-reads every configuration, task, revision,
   document, handoff, message, transition and journal page, comparing content byte-for-byte and
   checking list isolation.
3. Run the actual local AI sessions in an isolated workspace that contains only the published
   `kfactory-planning@2` skill copy:
   ```bash
   pnpm --filter web kfactory:m0-smoke -- local-ai prepare
   pnpm --filter web kfactory:m0-smoke -- local-ai run
   pnpm --filter web kfactory:m0-smoke -- local-ai verify
   ```
   The harness spawns real `kilo run --pure --auto --dir <workspace>` sessions with only the
   minimal non-secret process settings, `KFACTORY_BASE_URL` and `KFACTORY_TOKEN` environment
   variables (no organization header or other operator environment inheritance). The
   prompts instruct the AI to clarify a typo without writing, create and edit a no-PRD one-unit
   task, create a structured task with milestones, PRD/contract/JSON documents, revisions,
   retirement, plan/checklist edits, a newer profile revision with explicit preview and repin,
   contract publication and handoff revisions, then have fresh sessions ask a pinned question,
   reply, post a task-wide update, create a context link and re-read the older handoff. Session
   logs stay in the gitignored run directory. `local-ai verify` re-checks the persisted records
   without running sessions.
4. Operator membership check. Remove B from organization X in Cloud membership management, then:
   ```bash
   pnpm --filter web kfactory:m0-smoke -- verify --operator-step membership-removed-b
   ```
   The check fails if B still reaches X; it verifies empty 404 denials for B X reads/downloads
   while B Personal and A X/A Personal still match the manifest. Re-add B to X after recording the
   result; restoration must return access with data intact.
5. Operator grant revocation check. Revoke A's independent KFactory grant through Superadmin user
   management with step-up, and confirm the Cloud audit record and note in the operator evidence.
   Keep A's old device-session token and obtain a fresh device-session token for A, then:
   ```bash
   KFACTORY_M0_TOKEN_A_FRESH='<fresh token>' \
     pnpm --filter web kfactory:m0-smoke -- verify --operator-step revoked-a
   ```
   The check verifies old-session denials on Personal/X/Y lists, reads, journals, messages,
   downloads and writes, fresh-session denial, and that B X remains intact. A missing fresh token
   is recorded as blocked, not passed. Restore A's grant during cleanup.
6. Browser viewer checks against the deployed viewer using the same manifest and actor storage
   states:
   ```bash
   pnpm --filter web exec playwright test --config=playwright.kfactory-m0-smoke.config.ts
   ```
   Checks run for A, B and the ungranted member: ordinary Cloud pages, KFactory sidebar placement
   immediately after Cloud Agent with no popup item, manifest prompts and historical revisions,
   milestones/units/checklists and waiting reasons, journal, documents with old revisions,
   handoffs with old revisions, messages, hard reloads, zero mutation controls and zero
   non-GET/API write requests, cross-workspace deep links, denied organization routes and
   content non-disclosure. Browser case results are written to `browser-cases.json` in the report
   directory.
7. Rebuild sanitized evidence after the browser phase:
   ```bash
   pnpm --filter web kfactory:m0-smoke -- report
   ```
   `evidence.md` and `evidence.json` list every case with expected/actual summaries, outcomes,
   retries, deployment/schema/skill versions, operator actions, follow-up verification commands
   and the disposable cleanup inventory.

### Evidence, cleanup and rollback

- Record non-secret deployment and schema versions, commands, operator actions, sanitized
  case-level outcomes, retries, failures and cleanup on the proof issue. Never paste document,
  prompt, handoff, message or journal text, tokens, cookies, signed URLs or credential-bearing
  URLs. A skipped, blocked or failed required case is not a pass.
- Cleanup order: restore prior grants and memberships first (re-add B to X, restore A's grant);
  then remove only the disposable test profiles, workspace rows and unreferenced Blob objects
  using the erasure and cleanup paths in [Failure, rollback and cleanup](#failure-rollback-and-cleanup)
  and [Retention, legacy data and account cleanup](#retention-legacy-data-and-account-cleanup).
  Do not delete historical rows, retained pins, `factory.access_grants`, or ready content outside
  the documented erasure flow. Keep dispatch off.
- Review proof with the owner before scheduling any execution work. If verification fails, stop
  writing disposable data, revoke the disposable grants, record the failing case IDs and sanitized
  evidence, and use the rollback steps in [Operator handoff checklist](#operator-handoff-checklist)
  without dropping KFactory tables or restoring the old admin check constraint.
- A local Docker run with limited memory cannot fit the full Next.js container; use the
  documented host-side viewer fixture (`playwright.kfactory-m0-smoke-local.config.ts`) only when
  that limit is hit, and report the limitation explicitly instead of claiming a container pass.

## Local M0 E2E validation

`pnpm --filter web kfactory:m0-local` provisions an isolated loopback-only environment with:

- one disposable `pgvector/pgvector:pg18` container holding separate `cloud` and `factory`
  databases (fresh Cloud migrations, fresh Factory migrations, restricted `factory_app` runtime
  role grants parsed from the SQL block above),
- one local Vercel Blob-compatible substitute container with file persistence, store-id
  validation and controlled put/get/delete fault injection,
- one Next.js development container sharing the PostgreSQL network namespace so Factory
  connections use loopback without TLS fallbacks, and
- synthetic identities, dedicated Personal profiles, real device-authorization credentials and
  Superadmin tRPC grant/revoke management exercised against the live HTTP API.

The entry point refuses to start with non-loopback `KFACTORY_M0_LOCAL_API_URL` /
`KFACTORY_M0_BASE_URL` or `KFACTORY_M0_LOCAL_BLOB_URL` / `KFACTORY_M0_BLOB_URL`, and refuses a
Vercel production environment. Verify the guard without provisioning:

```bash
pnpm --filter web kfactory:m0-local -- --guard-check
KFACTORY_M0_BASE_URL=https://app.kilo.ai pnpm --filter web kfactory:m0-local -- --guard-check
```

Run the complete local matrix, real local-agent scenarios and failure injection:

```bash
pnpm --filter web kfactory:m0-local
```

### Local viewer development

The read-only viewer can be exercised locally without Production access using the same isolated
PostgreSQL, local Blob substitute and synthetic identities:

1. Prepare the local environment and loopback test database:
   ```bash
   pnpm dev:setup-env
   pnpm test:db
   ```
   `pnpm test:db` starts the repository-managed PostgreSQL container and applies Cloud migrations. A
   primary checkout reads the committed loopback `POSTGRES_URL` from `apps/web/.env.test`; an offset
   worktree also writes its port to `apps/web/.env.test.local`.
2. Run the local viewer browser suites (Next dev on `localhost:3310`, fake UTS session setup, a
   fake Blob server and per-test owners/plans seeded through the real `/api/kfactory` HTTP API):
   ```bash
   pnpm --filter web kfactory:viewer-e2e
   KFACTORY_VIEWER_MODE=missing-stores pnpm --filter web kfactory:viewer-e2e
   pnpm --filter web kfactory:m0-smoke-local
   ```
   The enabled suite covers desktop and mobile navigation, empty/loading states, reply and
   decision trace, both sidebars, workspace switching, teammate visibility, membership loss,
   foreign/ungranted denials, revoked permissions and zero viewer writes. `KFACTORY_VIEWER_MODE=missing-stores`
   covers the unavailable state and hidden navigation. The local manifest suite exercises the
   Personal, organization and ungranted checks. Screenshots default to
   `apps/web/test-results/kfactory-viewer/screenshots`; set `KFACTORY_VIEWER_SCREENSHOT_DIR` to a
   fresh directory to keep captures across runs. Install Chromium once with
   `pnpm --filter web exec playwright install chromium`. Each run creates unique synthetic owners
   and reseeds its plans; to reset a manual local run, drop/recreate the `factory` database in the
   loopback PostgreSQL container (or remove the compose volume and rerun `pnpm test:db`).
3. For interactive inspection with the full local app, API, isolated PostgreSQL, Blob substitute and
   local agent setup, run the M0 runner and keep its environment:
   ```bash
   pnpm --filter web kfactory:m0-local --keep-environment
   ```
   The script prints the synthetic base URL and run tag and writes evidence to
   `/tmp/kfactory-m0-evidence-<runTag>` by default (or the `--evidence-dir <dir>` path). Synthetic
   identities are recorded in that directory's `local-evidence.json` as
   `kf-<tag>-a|b|c|d@example.com` and `kf-<tag>-admin|superadmin@admin.example.com`; sign in through
   the local fake-login flow (`GET /api/auth/csrf` for a CSRF token and cookie, then
   `POST /api/auth/callback/fake-login` with `csrfToken`, `email`, `callbackUrl` and `json=true`),
   then open the printed base URL's `/kfactory` route. Use `--skip-agents` or
   `KFACTORY_M0_AGENT_SCOPES=personal` for a shorter seed; the kept run is synthetic and
   loopback-only. A kept run records `cleanup: null` in `local-evidence.json` and leaves its
   resources named by the run tag behind; remove them explicitly:
   ```bash
   docker rm -f kf-m0-<runTag>-web kf-m0-<runTag>-blob kf-m0-<runTag>-pg
   docker volume rm kf-m0-<runTag>-pgdata
   rm -rf /tmp/kfactory-m0-local-<runTag>
   ```
   The evidence directory is preserved for inspection; delete it separately when it is no longer
   needed.

By default the script exports `HEAD` into a disposable build directory and builds
`kfactory-local:<sha>` with `apps/web/tests/kfactory-m0-smoke/local/Dockerfile`. Set
`KFACTORY_M0_LOCAL_IMAGE` to reuse a prebuilt image. Iteration flags: `--skip-api`,
`--skip-local`, `--skip-agents`, `--skip-failure`, `--keep-environment`,
`--evidence-dir <dir>`, `--image <tag>`. `KFACTORY_M0_AGENT_SCOPES=personal` or
`KFACTORY_M0_AGENT_SCOPES=personal,x` limits real agent scenarios during development; unknown
scope tokens are rejected. Real Kilo CLI sessions run on the host (the CLI binary and authenticated profile are
host-only) against the containerized application through the local recording proxy; each session
gets a fresh workspace containing only `docs/kfactory-skills/kfactory-planning/SKILL.md`, an
isolated XDG home with only copied CLI auth/config files, and a new device-session credential.

Screenshots from genuine running terminal output can be captured by starting the command in
XQuartz `xterm` with a matching title:

```bash
xterm -fa Menlo -fs 12 -geometry 165x48 -bg '#0f172a' -fg '#e5e7eb' \
  -T "KFactory M0 Local E2E" -e bash -c \
  'cd apps/web && KFACTORY_M0_SCREENSHOT_TITLE="KFactory M0 Local E2E" \
   KFACTORY_M0_CHECKPOINT_PAUSE_MS=400 pnpm run kfactory:m0-local; exec sleep 600'
```

The script writes `report/evidence.md`, `report/evidence.json`, `local-evidence.json`,
`local-run.log` and optional `screenshots/*.png` under the evidence directory, then removes its
containers, PostgreSQL volume, disposable run directory and agent-created temporary files and
records `local.cleanup.verification`. No Production endpoint, credential, database, Blob store,
user, grant or record is contacted.
