# Organization Permission Policy v2 Activation

Use this checklist only for the first `org_permission_policy` enrollment authorized by the organization-permission-policy M1 plan. It enrolls one dedicated non-customer test Enterprise organization. It does not authorize customer or second-organization enrollment.

Keep live organization, group, account, token, policy, and session values in the restricted change record. Do not add them to source control, pull requests, issue comments, or shared logs.

## Required access

- A Cloud release operator with production `/admin/gateway` access, allowed network origin, live browser session, and step-up proof.
- A dedicated test account that is a direct owner or admin of the approved Enterprise organization and a member of the approved group.
- A scoped internal-read-proxy DB token saved locally with `node scripts/kilo-read.mjs login --service db`.
- Member credentials for the approved organization and a separate non-enrolled control organization.
- The published VS Code `v7.10.0` VSIX and the pinned v1-only `v7.9.0` VSIX for the execution OS.

## Stop conditions

Stop without changing production when any of these is true:

- The production `org_permission_policy` array is not empty.
- The target organization, group, or account differs from the restricted approval.
- The target is deleted, non-Enterprise, a customer tenant, or not dedicated to testing.
- The test account is blocked, lacks direct owner/admin membership, or is not in the approved group.
- An applicable organization-default or member-group schema-v1 binding exists.
- The serving Cloud revision does not contain the required v2 delivery and editor changes.
- Scoped read, platform-admin, test-account, released-client, or rollback access is unavailable.

## 1. Record approval and deployment

In the restricted change record, capture:

- Operator approval and scheduled UTC activation time.
- Exact organization, group, test account, and neutral-control identifiers.
- Execution OS.
- Published `v7.10.0` and v1-only `v7.9.0` VS Code artifact URLs and SHA-256 digests.
- Admin BuildInfo serving commit and deployment time.

For the current macOS arm64 activation, pin and verify these published assets:

- `v7.10.0`: `https://github.com/Kilo-Org/kilocode/releases/download/v7.10.0/kilo-vscode-darwin-arm64.vsix`, SHA-256 `b8cbebbf665af8ad66b9d1a16f84c9b49add07895c070b186d5ee9e44713150e`.
- v1-only `v7.9.0`: `https://github.com/Kilo-Org/kilocode/releases/download/v7.9.0/kilo-vscode-darwin-arm64.vsix`, SHA-256 `6849451d4d8fe041be9d709207d834551aa97c68f05dcd4cb7c0a0dba453c5d8`.

Re-read the GitHub release metadata before download and stop if the published digest differs. For another execution OS, record and verify the matching platform asset instead of reusing these macOS digests.

Confirm the serving commit contains Cloud merges `e9098f5aa5719e80389f096b018f694da0ce2c22` and `c1b20a9ac5630cc5ab63cb7624c981c5c09dafae`:

```bash
git merge-base --is-ancestor e9098f5aa5719e80389f096b018f694da0ce2c22 <serving-commit>
git merge-base --is-ancestor c1b20a9ac5630cc5ab63cb7624c981c5c09dafae <serving-commit>
```

## 2. Run read-only preflight

Use the internal read proxy, not a direct production PostgreSQL connection. Replace placeholders only in the restricted operator environment and do not publish the output.

Confirm the complete allowlist is empty:

```sql
SELECT COALESCE(
  config -> 'organization_features' -> 'org_permission_policy',
  '[]'::jsonb
) AS org_permission_policy
FROM ai_gateway_config
WHERE id = 1;
```

Confirm the approved scope:

```sql
WITH target AS (
  SELECT
    '<organization-uuid>'::uuid AS organization_id,
    '<group-uuid>'::uuid AS group_id,
    '<kilo-user-id>'::text AS user_id
)
SELECT
  o.id,
  o.name,
  o.plan,
  o.deleted_at,
  o.settings ->> 'is_sales_demo' AS is_sales_demo,
  m.role,
  u.id IS NOT NULL AS account_exists,
  (u.blocked_at IS NOT NULL OR u.blocked_reason IS NOT NULL) AS account_blocked,
  g.id IS NOT NULL AS group_belongs_to_organization,
  gm.group_id IS NOT NULL AS account_is_in_group
FROM target t
JOIN organizations o ON o.id = t.organization_id
LEFT JOIN organization_memberships m
  ON m.organization_id = t.organization_id
 AND m.kilo_user_id = t.user_id
LEFT JOIN kilocode_users u ON u.id = t.user_id
LEFT JOIN organization_groups g
  ON g.organization_id = t.organization_id
 AND g.id = t.group_id
LEFT JOIN organization_group_memberships gm
  ON gm.organization_id = t.organization_id
 AND gm.group_id = t.group_id
 AND gm.kilo_user_id = t.user_id;
```

Require a live Enterprise organization, direct owner/admin membership, an existing unblocked account, and both group booleans set to true.

Confirm there is no applicable schema-v1 attachment:

```sql
WITH target AS (
  SELECT
    '<organization-uuid>'::uuid AS organization_id,
    '<kilo-user-id>'::text AS user_id
)
SELECT
  (
    SELECT count(*)
    FROM organization_default_policy_links l
    JOIN organization_named_policies p
      ON p.organization_id = l.organization_id
     AND p.id = l.policy_id
     AND p.kind = l.kind
    JOIN target t ON t.organization_id = l.organization_id
    WHERE p.schema_version = 1
  ) AS default_v1_bindings,
  (
    SELECT count(*)
    FROM organization_group_policy_links l
    JOIN organization_named_policies p
      ON p.organization_id = l.organization_id
     AND p.id = l.policy_id
     AND p.kind = l.kind
    JOIN target t ON t.organization_id = l.organization_id
    JOIN organization_group_memberships gm
      ON gm.organization_id = l.organization_id
     AND gm.group_id = l.group_id
     AND gm.kilo_user_id = t.user_id
    WHERE p.schema_version = 1
  ) AS member_group_v1_bindings;
```

Both counts must be zero. The group count covers every group containing the test account, not only the approved policy group. Unlinked old records are inert and must not be migrated, reset, or deleted.

## 3. Capture the neutral baseline

Create the private evidence directory. The probe refuses a non-canonical, symlinked, non-owned, or group/world-accessible directory or file.

```bash
install -d -m 700 "$HOME/.local/state/kilo"
```

Run the deployed probe against the approved organization before enrollment. The subshell limits the bearer to this one probe even on failure. The probe creates a mode-0600 baseline containing only the exact scope, strong ETag, response-body digest, and non-reversible credential digest needed to require the same bearer for transition evidence.

```bash
(
  read -rs KILO_POLICY_PROBE_TOKEN
  export KILO_POLICY_PROBE_TOKEN
  KILO_POLICY_PROBE_MODE=production \
  KILO_POLICY_PROBE_URL='https://app.kilo.ai/api/organizations/<organization-uuid>/policy/permission?os=macos' \
  KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID='<organization-uuid>' \
  KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION=1 \
  KILO_POLICY_PROBE_EXPECTED_MANAGED=false \
  KILO_POLICY_PROBE_BASELINE_ACTION=capture \
  KILO_POLICY_PROBE_BASELINE_FILE="$HOME/.local/state/kilo/policy-target-baseline.json" \
  node scripts/check-permission-policy-etag.mjs
)
```

Require schema v1, `managed: false`, a strong-tag `200`, and an exact bodyless `304` replay.

Run the same neutral capture in a new subshell for the separate non-enrolled control, prompting for its member bearer and using its organization ID, URL, and a different baseline file. Never reuse a bearer or baseline file across organizations.

## 4. Enroll exactly one organization

1. Open production `/admin/gateway` with the platform-admin browser session.
2. Open Organization Features and verify `org_permission_policy` is empty.
3. Enter only the approved organization UUID and verify its previewed name is the approved non-customer test organization.
4. Save once.
5. Reload Organization Features and require the complete array to contain exactly the approved UUID.
6. Repeat the read-only allowlist query and record the post-save result and `ai_gateway_config.updated_at`.

Do not proceed from a stale browser tab. If another entry appears before or after save, stop and restore only with an explicitly reviewed array.

## 5. Author the fresh policy

Using the dedicated test account's ordinary organization browser session:

1. Open Groups for the approved organization.
2. Confirm managed policy is active, schema version is 2, and writes are enabled.
3. Create a new minimal v2 agent-permissions policy with an observable deny or ask decision.
4. Attach it only to the approved test group, not the organization default.
5. Record the policy revision and `organization.named_policy.change` audit event in the restricted record.

Do not reuse, convert, relink, reset, or delete a schema-v1 record.

## 6. Verify deployed delivery

Run the production probe in transition mode with the target baseline captured before enrollment:

```bash
(
  read -rs KILO_POLICY_PROBE_TOKEN
  export KILO_POLICY_PROBE_TOKEN
  KILO_POLICY_PROBE_MODE=production \
  KILO_POLICY_PROBE_URL='https://app.kilo.ai/api/organizations/<organization-uuid>/policy/permission?os=macos' \
  KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID='<organization-uuid>' \
  KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION=2 \
  KILO_POLICY_PROBE_EXPECTED_MANAGED=true \
  KILO_POLICY_PROBE_BASELINE_ACTION=transition \
  KILO_POLICY_PROBE_BASELINE_FILE="$HOME/.local/state/kilo/policy-target-baseline.json" \
  node scripts/check-permission-policy-etag.mjs
)
```

Require:

- Identity and Brotli requests return the same unencoded managed-v2 body and strong ETag.
- The pre-enrollment v1 tag receives the current `200`, not `304`.
- Exact v2 replay returns `304`, the same ETag, and zero body bytes.
- The separate non-enrolled control passes `KILO_POLICY_PROBE_BASELINE_ACTION=compare` with its own baseline file, proving the exact body and ETag are unchanged as well as schema v1 and `managed: false`.

## 7. Verify released clients

1. Pin the exact `v7.10.0` and v1-only `v7.9.0` release URLs, platform-specific asset names, and GitHub-published SHA-256 digests in the restricted record. For macOS arm64, the assets are `kilo-vscode-darwin-arm64.vsix`; verify the currently published digests rather than trusting a copied filename.
2. Download both assets from their pinned release URLs and verify each local SHA-256 digest before installation.
3. Install `v7.10.0` into an isolated VS Code extensions and user-data directory on the recorded OS.
4. Sign in as the approved test account and select the approved organization.
5. Exercise the policy's observable deny or ask decision and record the result without user content or credentials.
6. Install the verified `v7.9.0` asset into a separate isolated profile, refresh it against the managed-v2 organization, and require update-required or policy-unavailable behavior. It must not continue managed work or fall back to unmanaged/local rules.
7. Record both exact versions, release URLs, asset names, digests, isolated profile paths, and outcomes.

## 8. Record completion evidence

Record only non-secret evidence:

- Activation UTC time and serving commit.
- Released artifacts and execution OS.
- Empty preflight and exact one-organization post-save count.
- Fresh policy revision and group-only attachment.
- Managed-v2 decision, incompatible-reader refusal, and unchanged neutral control.
- HTTP statuses, strong-tag equality/inequality, bodyless replay, schema, and managed state.
- Exact test, typecheck, lint, and local E2E commands and outcomes.
- Confirmation that no old policy record or binding was migrated, reset, or deleted.

## Rollback

Rollback is non-destructive:

1. Snapshot and re-read the complete allowlist.
2. Remove only the approved pilot UUID in `/admin/gateway`.
3. Save once, reload, and confirm the allowlist is empty.
4. Verify Groups writes are disabled and member delivery is neutral schema v1 with `managed: false`.
5. Leave policies and links stored. Record that re-enrollment would reactivate that state.
