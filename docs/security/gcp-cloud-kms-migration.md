# GCP Cloud KMS envelope migration (`IMP-19`, Phase 1)

Status: expand + dual-read foundation. The RSA path still serves every read, and
new KMS envelopes are readable by `decryptDualEnvelope`. No row is rewritten in
this phase.

Decision: `Q24` in `sts-uts-threat-model.md`. AWS KMS remains isolated for
customer BYOK; this keyring is only for Kilo-owned Postgres envelopes.

## 1. Envelope contract

`@kilocode/encryption` writes one versioned JSON object per secret:

```json
{
  "scheme": "gcp-kms-aes-256-gcm",
  "version": 1,
  "kmsKeyVersionName": "projects/<project>/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/scm-oauth/cryptoKeyVersions/1",
  "wrappedDek": "<base64>",
  "iv": "<base64 12 bytes>",
  "tag": "<base64 16 bytes>",
  "ciphertext": "<base64>"
}
```

- Payload: AES-256-GCM under a fresh 32-byte DEK, standard **12-byte IV** and
  16-byte tag. `ciphertext` and `tag` are separate so the IV and tag sizes are
  explicit on disk.
- DEK wrap: Cloud KMS `CryptoKey:encrypt` with the row-identity AAD in
  `additionalAuthenticatedData`. The KMS response `name` is stored as
  `kmsKeyVersionName`, so decryption targets the exact version that wrapped the
  row even after rotation. A retry never re-wraps under a newer version.
- AAD: mandatory, non-empty, at most 64 KiB. It is passed unchanged to both
  layers. A ciphertext moved to another row fails at Cloud KMS; a locally
  swapped payload fails at AES-GCM.
- Key scope: the decrypter rejects a `kmsKeyVersionName` outside its configured
  CryptoKey, so a tampered envelope cannot select another key.
- Distinguishable: the scheme differs from `rsa-aes-256-gcm`; `classifyEnvelope`
  returns `gcp-kms`, `legacy-rsa`, or `unknown`. A tampered GCP envelope keeps
  the `gcp-kms` classification, so its field error is reported instead of
  falling back to RSA.

Verify the AAD is the table's existing builder, not a new string. New AAD text
would make dual-read and the re-wrap job inconsistent.

## 2. Authentication and IAM

| Principal | Token path | Key | Role |
|:---|:---|:---|:---|
| `apps/web` | Vercel OIDC -> GCP WIF (`mintVercelWifAccessToken`, Step 05 M2) wrapped by `createVercelWifAccessTokenSource` | `scm-oauth`, `slack-oauth`, `byoc-credentials`, `cloud-agent-env` | `roles/cloudkms.cryptoKeyEncrypter` |
| `services/git-token-service` | Service-account JWT -> OAuth2 (`createServiceAccountJwtTokenSource`), 30-day Infisical auto-rotated key via STS (Step 05 M9) | `scm-oauth` | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/cloud-agent-next` | same | `byoc-credentials`, `cloud-agent-env` | `roles/cloudkms.cryptoKeyDecrypter` |

`apps/web` uses the encrypter client only. It has no decrypter binding on any
key, so a web compromise can write new credentials but cannot read existing SCM,
BYOC, or agent-env rows.

`slack-oauth` needs one extra step before its writer moves: the Slack Web API
client still runs in `apps/web` and reads `slack_oauth_credentials`. Keep that
table on RSA until the client moves to a Worker, or record a reviewed,
scoped `cryptoKeyDecrypter` exception for `apps/web` on `slack-oauth` alone.
Do not add that binding by default; the script stays encrypt-only for web.

Cloudflare Workers have no GCP-accepted OIDC issuer today (`sts.kiloapps.io`
serves Ed25519, which GCP WIF rejects). The JWT source is the interim
credential path; keyless WIF for Workers waits for an ES256 issuer.

## 3. Provisioning

Run `scripts/security/setup-gcp-kms-envelopes.sh`. It is idempotent: an existing
keyring, key, or IAM binding is left unchanged. Required environment:

| Variable | Meaning |
|:---|:---|
| `KILO_GCP_PROJECT` | Project that owns the keyring |
| `WEB_SA_EMAIL` | `apps/web` service account |
| `GIT_TOKEN_SERVICE_SA_EMAIL` | `git-token-service` service account |
| `CLOUD_AGENT_NEXT_SA_EMAIL` | `cloud-agent-next` service account |
| `KILO_KMS_LOCATION` | Optional, default `europe-west3` |
| `KILO_KMS_KEYRING` | Optional, default `kilo-envelopes` |
| `DRY_RUN=1` | Print commands without running them |

Each CryptoKey is created with `--purpose=encryption --rotation-period=90d`
(software protection, Google symmetric encryption). Automatic rotation keeps old
versions ENABLED; stored envelopes pin their version, so no row is stranded.

Verify with:

```sh
gcloud kms keys list --location=europe-west3 --keyring=kilo-envelopes \
  --project="$KILO_GCP_PROJECT"
```

## 4. Online re-wrap: expand, verify, contract

Never ship the KMS writer and the KMS reader in the same deploy. Deploy order:

1. **Expand (reader):** ship `decryptDualEnvelope` on every reader while writers
   still produce RSA. Nothing about reads changes.
2. **Verify reader:** confirm both formats decrypt in staging and in a read-only
   production probe. Keep the RSA private keys configured.
3. **Expand (writer):** switch one table's writer to `createGcpKmsEncrypter`.
   Rollback is a revert of this deploy; the reader from step 1 already handles
   both formats, so old RSA rows and new KMS rows stay readable.
4. **Backfill:** run one table at a time. Page by primary key, decrypt with
   `decryptDualEnvelope`, encrypt with the table's existing AAD, and write only
   if the row still holds the value that was read:

   ```sql
   UPDATE <table> SET <column> = $new
    WHERE id = $id AND <column> = $old
   ```

   Zero rows updated means a concurrent write won; re-read the row. Never
   overwrite a newer ciphertext with a re-wrap of an older one.
5. **Verify:** for each column, count rows whose stored value classifies as
   `legacy-rsa`. The count must be zero, and the KMS audit log must show no
   unexpected decrypt principals.
6. **Contract:** after the agreed quiet period with zero legacy rows, remove the
   RSA private key from the reader configuration, then delete the retired key
   material. Removing keys before every row is re-wrapped makes those rows
   unreadable permanently.

### Wave 1 (highest HNDL value) — key `scm-oauth` / `slack-oauth`

| Table and columns | CryptoKey | AAD source |
|:---|:---|:---|
| `user_github_app_tokens.access_token_encrypted`, `refresh_token_encrypted` | `scm-oauth` | `tokenEnvelopeAad` in `apps/web/src/lib/integrations/platforms/github/user-token-envelope.ts` |
| `platform_oauth_credentials.access_token_encrypted`, `refresh_token_encrypted` | `scm-oauth` | GitLab/Bitbucket OAuth AAD builders in `packages/worker-utils` |
| `platform_access_token_credentials.token_encrypted` | `scm-oauth` | GitLab personal/project token and Bitbucket workspace AAD builders |
| `slack_oauth_credentials.access_token_encrypted`, `refresh_token_encrypted` | `slack-oauth` | `buildSlackOAuthCredentialAad` |

`platform_oauth_credentials.oauth_client_secret_encrypted` is dead and is
dropped by the separate bearer-hashing change; do not re-wrap it.

Move `slack_oauth_credentials` only after the Slack client move or an approved
scoped decrypter exception, because its reader is still `apps/web`.

### Wave 2 — key `byoc-credentials` / `cloud-agent-env`

| Table and columns | CryptoKey | AAD source |
|:---|:---|:---|
| `byoc_connections.credentials_encrypted` | `byoc-credentials` | write-time BYOC purpose AAD |
| `cloud_agent_environment_vars.value` | `cloud-agent-env` | per-row owner/session/name AAD |
| `agent_environment_profile_vars.value` | `cloud-agent-env` | per-row profile/name AAD |
| `agent_environment_profile_mcp_servers.config` | `cloud-agent-env` | walk the JSONB and re-wrap each encrypted leaf with its own AAD |

Wave 2 rows are larger and more likely to be rewritten concurrently. Use a
smaller batch and the same conditional update.

## 5. Failure handling

| State | Behavior |
|:---|:---|
| Empty | No envelope returns no secret. Never invent or cache an empty secret. |
| Happy | Encrypt, then unwrap or open. Zero the DEK after use. |
| Retryable (429, 5xx, transport) | Up to 3 attempts with Retry-After or exponential backoff (capped at 5 s), then `GcpKmsTransientError`. The caller may retry the request. |
| Non-retryable (401/403) | `GcpKmsAuthError`, one attempt, fail closed. Alert; do not retry. |
| Non-retryable (400, AAD mismatch) | `GcpKmsRejectedError` or `GcpKmsIntegrityError`, fail closed. Treat as tampering or misconfiguration; log the table and row id only. |

The optional DEK cache (`dekCache: { ttlMs, maxEntries }`) is off by default. It
stores only unwrapped DEKs, bounded by TTL and entry count, and never leaves the
process. Enable it only for a read-heavy path that repeats the same row.

## 6. Tests

Unit tests use a mocked HTTP transport and make no live Cloud KMS call:

```sh
pnpm --filter @kilocode/encryption test
pnpm --filter @kilocode/encryption typecheck
pnpm exec oxlint --config .oxlintrc.json packages/encryption/src
pnpm exec oxfmt --check packages/encryption/src docs/security/gcp-cloud-kms-migration.md
```

The suites cover round-trip encrypt/decrypt, AAD mismatch at the local GCM and
KMS layers, legacy and KMS dual-read, retryable versus non-retryable errors,
bounded cache behavior, and the encrypt-only/decrypt-only client split.
