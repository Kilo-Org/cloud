# Organization Permission Policy v2 Activation

Use this checklist for the first `org_permission_policy` enrollment. It authorizes one dedicated non-customer test Enterprise organization, not customer or second-organization rollout.

## Stop conditions

Stop without changing production if:

- The production allowlist is not empty.
- The selected organization, group, or account is not fresh dedicated test scope.
- The organization is not Enterprise or the account is not a direct owner/admin member of the test group.
- The serving Cloud revision does not contain the v2 delivery and editor changes.
- Rollback access is unavailable.

Operator attestation is sufficient. No database, internal-read-proxy, SQL, or separate neutral-control organization is required.

## 1. Record the rollout

Record the operator, UTC activation time, test organization/group/account, execution OS, and serving Cloud commit in the restricted change record. Keep live identifiers, credentials, policy content, and session data out of source control and public comments.

Confirm the serving commit contains Cloud merges `e9098f5aa5719e80389f096b018f694da0ce2c22` and `c1b20a9ac5630cc5ab63cb7624c981c5c09dafae`:

```bash
git merge-base --is-ancestor e9098f5aa5719e80389f096b018f694da0ce2c22 <serving-commit>
git merge-base --is-ancestor c1b20a9ac5630cc5ab63cb7624c981c5c09dafae <serving-commit>
```

For macOS arm64, pin these published artifacts:

- `v7.10.0`: `https://github.com/Kilo-Org/kilocode/releases/download/v7.10.0/kilo-vscode-darwin-arm64.vsix`, SHA-256 `b8cbebbf665af8ad66b9d1a16f84c9b49add07895c070b186d5ee9e44713150e`.
- v1-only `v7.9.0`: `https://github.com/Kilo-Org/kilocode/releases/download/v7.9.0/kilo-vscode-darwin-arm64.vsix`, SHA-256 `6849451d4d8fe041be9d709207d834551aa97c68f05dcd4cb7c0a0dba453c5d8`.

Re-read the GitHub release metadata before download and verify the local digests. Use the matching platform assets on another OS.

## 2. Capture neutral v1

Before enrollment, run the production probe against the fresh test organization. Prompt for the member bearer inside the subshell so it is not written to shell history or inherited by later programs.

```bash
(
  read -rs KILO_POLICY_PROBE_TOKEN
  export KILO_POLICY_PROBE_TOKEN
  KILO_POLICY_PROBE_MODE=production \
  KILO_POLICY_PROBE_URL='https://app.kilo.ai/api/organizations/<organization-uuid>/policy/permission?os=macos' \
  KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID='<organization-uuid>' \
  KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION=1 \
  KILO_POLICY_PROBE_EXPECTED_MANAGED=false \
  node scripts/check-permission-policy-etag.mjs
)
```

Record the printed strong ETag. Require schema v1, `managed: false`, a strong-tag `200`, and an exact bodyless `304` replay.

## 3. Enroll the test organization

1. Open production `/admin/gateway` with the platform-admin browser session.
2. Confirm `org_permission_policy` is empty.
3. Enter only the approved test organization UUID and verify the previewed name.
4. Save once, reload, and require the complete allowlist to contain exactly that UUID.

If another entry appears, stop and restore the empty allowlist.

## 4. Author the fresh policy

Using the dedicated test account:

1. Open Groups for the test organization.
2. Create a new v2 policy with one observable deny or ask decision.
3. Attach it only to the dedicated test group, not the organization default.
4. Record the resulting policy revision without publishing policy content.

Do not migrate, convert, reset, relink, or delete an old policy.

## 5. Verify deployed v2

Run the production probe with the neutral ETag recorded before enrollment:

```bash
(
  read -rs KILO_POLICY_PROBE_TOKEN
  export KILO_POLICY_PROBE_TOKEN
  KILO_POLICY_PROBE_MODE=production \
  KILO_POLICY_PROBE_URL='https://app.kilo.ai/api/organizations/<organization-uuid>/policy/permission?os=macos' \
  KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID='<organization-uuid>' \
  KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION=2 \
  KILO_POLICY_PROBE_EXPECTED_MANAGED=true \
  KILO_POLICY_PROBE_PREVIOUS_ETAG='<neutral-v1-etag>' \
  node scripts/check-permission-policy-etag.mjs
)
```

Require a managed-v2 `200` with a new strong ETag, a bodyless exact-replay `304`, and a `200` rather than `304` when the neutral v1 tag is supplied.

## 6. Verify released clients

1. Install the verified `v7.10.0` VSIX in an isolated VS Code profile.
2. Sign in as the test account, select the test organization, and exercise the policy's deny or ask decision.
3. Install the verified v1-only `v7.9.0` VSIX in a separate profile.
4. Refresh it against managed v2 and require update-required or policy-unavailable behavior. It must not continue managed work or fall back to local rules.

Record only versions, artifact digests, OS, serving commit, policy revision, observed decisions, HTTP statuses, and ETag equality or inequality.

## Rollback

1. Remove only the test organization UUID in `/admin/gateway`.
2. Save, reload, and confirm the allowlist is empty.
3. Verify member delivery returns neutral schema v1 with `managed: false` and Groups writes are disabled.
4. Leave policies and links stored. Re-enrollment would reactivate them.
