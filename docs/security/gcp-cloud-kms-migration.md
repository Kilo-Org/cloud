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
- Symmetric unwrap: `POST .../cryptoKeys/<key>:decrypt` on the configured
  CryptoKey. Cloud KMS does not accept a CryptoKeyVersion for symmetric decrypt;
  the stored version name is validation and cache identity only.
- AAD: mandatory, non-empty, at most 64 KiB. It is passed unchanged to both
  layers. A ciphertext moved to another row fails at Cloud KMS; a locally
  swapped payload fails at AES-GCM.
- Key scope: the decrypter rejects a `kmsKeyVersionName` outside its configured
  CryptoKey. Components and the numeric version are validated as canonical
  identifiers, so a tampered envelope cannot select another key or version form.
- Integrity: every KMS call carries CRC32C values for plaintext/AAD/ciphertext.
  The client verifies the returned and `verified*` CRC32C fields and discards a
  wrap or unwrap that fails.
- Distinguishable: the scheme differs from `rsa-aes-256-gcm`; `classifyEnvelope`
  returns `gcp-kms`, `legacy-rsa`, or `unknown`. A tampered GCP envelope keeps
  the `gcp-kms` classification, so its field error is reported instead of
  falling back to RSA.

## 2. Authentication and IAM

| Principal | Token path | Key | Role |
|:---|:---|:---|:---|
| `apps/web` | Vercel OIDC -> GCP WIF (`mintVercelWifAccessToken`, Step 05 M2) wrapped by `createVercelWifAccessTokenSource` | `scm-oauth`, `slack-oauth`, `byoc-credentials`, `cloud-agent-env`, `kiloclaw-env` | `roles/cloudkms.cryptoKeyEncrypter` |
| `services/git-token-service` | Cloudflare Workers `federated_credentials` (`KMS_GCP`, `provider: "gcp"`) -> GCP WIF `cloudflare-workers/kilo-federated` -> `kilo-kms-git-token-service@kilocode.iam.gserviceaccount.com` | `scm-oauth` | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/git-token-service` (writer prerequisite) | same | `scm-oauth` | `roles/cloudkms.cryptoKeyEncrypter` once refreshes write KMS envelopes |
| `services/cloud-agent-next` | Cloudflare Workers `federated_credentials` (`KMS_GCP`, `provider: "gcp"`) -> GCP WIF `cloudflare-workers/kilo-federated` -> `kilo-kms-cloud-agent-next@kilocode.iam.gserviceaccount.com` | `byoc-credentials`, `cloud-agent-env` | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/cloud-agent-next` (`/v1` writers) | same | `cloud-agent-env` only | `roles/cloudkms.cryptoKeyEncrypter` (`CLOUD_AGENT_NEXT_V1_WRITES=1`, the default); never on `byoc-credentials` or any other key |

`apps/web` is encrypt-only on `scm-oauth`, `byoc-credentials`, and
`cloud-agent-env`: it holds no decrypter binding there, so a web compromise can
write new credentials but cannot read existing SCM, BYOC, or agent-env rows. The
one exception is code-scoped: `apps/web/src/lib/gcp/kms-envelope.ts` exports
`createWebSlackKmsDecrypter`, pinned to `slack-oauth` for the Slack reader below.
It takes no key name, the Slack reader builds it only on a confirmed Vercel
production deployment, and it works only after the scoped `slack-oauth`
decrypter exception is granted.

`git-token-service` refreshes rotated GitHub, GitLab, and Bitbucket credentials
and writes them back (for example `gitlab-oauth-credential-refresher.ts` writes
the access token, refresh token, and a custom client secret). A KMS re-wrap of
either SCM table is therefore blocked until one of these is true:

- `git-token-service` holds `cryptoKeyEncrypter` on `scm-oauth`
  (`GIT_TOKEN_SERVICE_REFRESH_WRITES=1`), or
- refreshes write through a `apps/web` path that re-wraps the token, or
- the refresh writer is changed to stop writing that table.

Do not switch an SCM table or retire its RSA key while refreshes still write
legacy envelopes under a principal that cannot encrypt.

### Wave 1 readers (`IMP-19` Phase 2)

Every Wave 1 reader routes on `classifyEnvelope` before it loads an RSA key. A
`gcp-kms` row decrypts with the row's existing AAD and never falls back to RSA;
`legacy-rsa` and `unknown` rows keep the unchanged RSA path. No writer changes.

`git-token-service` validates the stored envelope and its CryptoKey before any
Cloud KMS call (`decryptGitTokenKmsEnvelope`), then sorts every failure into one
of three classes:

- **Configuration:** the `KMS_GCP` binding is absent, Cloud KMS refuses the
  identity (401/403), answers with a redirect or a non-400 4xx (404), or the
  envelope names a CryptoKey other than `scm-oauth`.
- **Unavailable:** Cloud KMS stays unavailable after retries (429, 5xx,
  transport), or its answer is unusable (bad JSON, too large, wrong DEK length,
  CRC32C mismatch).
- **Unreadable:** the stored value is not a well-formed envelope, its payload
  fails local AES-GCM authentication, or Cloud KMS answers 400 to the unwrap
  (an AAD mismatch, but also a key-side refusal such as a disabled version).

| Reader | Configuration | Unavailable | Unreadable |
|:---|:---|:---|:---|
| GitHub user credentials (`access`, `refresh`, `signing_key`) | `GitHubCredentialTemporaryError` (no managed-token fallback; commit signing: `signing_unavailable`) | `GitHubCredentialTemporaryError` (commit signing: `signing_unavailable`) | `credential_unreadable` (commit signing: `key_unavailable`) |
| GitLab `decrypt` / `auditDecrypt` | `temporarily_unavailable` / `configuration_error` | `temporarily_unavailable` / `configuration_error` | `unreadable` / `decrypt_failed` |
| Bitbucket OAuth | `temporarily_unavailable` | `temporarily_unavailable` | `reconnect_required` |
| Bitbucket workspace token | `temporarily_unavailable` | `temporarily_unavailable` | stored envelope or local AES-GCM failure: `encryption_unreadable` invalidation; Cloud KMS 400: `reconnect_required` without invalidation |
| `apps/web` Slack OAuth (own mapping) | `SlackCredentialDecryptionError` (also outside Vercel production, with no token exchange) | `transient`: `SlackCredentialKeysetReadError` (retryable); unusable answer: `SlackCredentialDecryptionError` | `SlackCredentialDecryptionError` |

`slack-oauth` needs one extra step before its writer moves: the Slack Web API
client still runs in `apps/web` and reads `slack_oauth_credentials`. Keep that
table on RSA until the client moves to a Worker, or record a reviewed, scoped
`cryptoKeyDecrypter` exception for `apps/web` on `slack-oauth` alone. The script
stays encrypt-only for web; no decrypter binding is added by default.

Both Workers authenticate with Cloudflare Workers native `federated_credentials`
and hold zero static service-account JSON keys. The production top-level
`KMS_GCP` binding (`provider: "gcp"`, scope
`https://www.googleapis.com/auth/cloudkms`) exchanges the Worker's Cloudflare
OIDC token through the Workload Identity Provider
`projects/1000529458754/locations/global/workloadIdentityPools/cloudflare-workers/providers/kilo-federated`
(issuer `https://oidc.cloudflare.com/accounts/e115e769bcdd4c3d66af59d3332cb394/federated`,
condition `assertion.execution == 'deployed'`) and impersonates the Worker's
service account (where that Worker's WIF subject holds
`roles/iam.workloadIdentityUser`). `env.dev`, local, and test configs carry no
`KMS_GCP` binding (and preview blocks are disallowed by repo config checks), so
the factories return `null` outside production.

### Keyless Worker transport

`createGcpKmsEncrypter` and `createGcpKmsDecrypter` accept exactly one
credential path:

| Option | Transport | Header |
|:---|:---|:---|
| `{ getAccessToken, fetch? }` | `fetch` (default: global `fetch`) with a caller-minted token | `Authorization: Bearer <token>` |
| `{ federatedBinding }` | `federatedBinding.fetch`, a Cloudflare `federated_credentials` binding (`provider: "gcp"`) that exchanges and attaches the GCP credential itself | none; the client never sees a token |

Passing both paths, neither, or `fetch` beside `federatedBinding` is a type
error and a `GcpKmsConfigurationError` at construction. Both paths share the
same request contract: `redirect: "manual"`, the 10 s timeout, finite retries,
AAD, CRC32C, canonical key-version checks, and DEK zeroization. A federated
failure never falls back to the RSA path.

`federatedBinding` is the keyless transport for `git-token-service` and
`cloud-agent-next`. `services/git-token-service/src/kms-envelope.ts` builds the
`scm-oauth` encrypter and decrypter from `env.KMS_GCP`;
`services/cloud-agent-next/src/kms-envelope.ts` builds decrypters for
`byoc-credentials` and `cloud-agent-env` and the `cloud-agent-env` encrypter of
the `/v1` profile and environment writers (`createCloudAgentKmsSealer`). Adding
the binding rewrites no row.

## 3. Provisioning

Run `scripts/security/setup-gcp-kms-envelopes.sh`. It is idempotent: an existing
keyring or CryptoKey is reused, and an existing binding is re-verified. The three
required service-account inputs and the defaulted `KILOCLAW_SA_EMAIL` are
validated before any resource write, and all four principals must be distinct.
`DRY_RUN=1` prints the full plan and makes zero
`gcloud` calls.

| Variable | Meaning |
|:---|:---|
| `KILO_GCP_PROJECT` | Project that owns the keyring |
| `WEB_SA_EMAIL` | `apps/web` service account |
| `GIT_TOKEN_SERVICE_SA_EMAIL` | `git-token-service` service account |
| `CLOUD_AGENT_NEXT_SA_EMAIL` | `cloud-agent-next` service account |
| `KILOCLAW_SA_EMAIL` | Optional, `kiloclaw` service account; default `kilo-kms-kiloclaw@$KILO_GCP_PROJECT.iam.gserviceaccount.com` (WIF subject `worker:9889c4fa567048e3801f182a4f0f8972`) |
| `KILOCLAW_REWRAP_WRITES` | Optional, `1` grants the `kiloclaw-env` encrypter prerequisite once DO re-wrap writes are enabled (default `0` forbids it) |
| `CLOUD_AGENT_NEXT_V1_WRITES` | Optional, default `1` grants and verifies the `cloud-agent-env` encrypter for `CLOUD_AGENT_NEXT_SA_EMAIL` (its `/v1` writers); `0` forbids it. The encrypter stays forbidden on `byoc-credentials` and every other key |
| `GIT_TOKEN_SERVICE_REFRESH_WRITES` | Optional, `1` grants the SCM encrypter prerequisite |
| `MODE` | Optional, `provision` (default) or `verify-only` |
| `VERIFY_EFFECTIVE_IAM` | Optional, `0` skips the effective permission matrix |
| `IAM_PROPAGATION_TIMEOUT_SECONDS` | Optional, default `60`; bounds the post-grant wait |
| `KILO_KMS_LOCATION` | Optional, default `europe-west3` |
| `KILO_KMS_KEYRING` | Optional, default `kilo-envelopes` |
| `DRY_RUN=1` | Print the plan offline, with no `gcloud` or `curl` call |

Each CryptoKey is created with `--purpose=encryption --rotation-period=90d`
(software protection, Google symmetric encryption). Automatic rotation keeps old
versions ENABLED; stored envelopes pin their version, so no row is stranded.

Service-account email syntax is validated before the dry-run/live split, so both
branches reject the same inputs. A reused key is validated before any IAM
binding: `ENCRYPT_DECRYPT` purpose, `SOFTWARE` protection, a `7776000s` (90-day)
rotation period, and an `ENABLED` primary version. Every binding is re-read from
the key policy with an exact role/member match, and forbidden roles are rejected.
The script then checks the full 4 principals x 5 keys x 2 operations matrix
through the Cloud KMS REST `:testIamPermissions` endpoint, as each principal,
which catches project-level inherited roles that a key policy cannot show. Each
service account's impersonated bearer token is minted once before the
propagation clock starts and reaches `curl` on stdin (`--disable --config -`),
so the token never appears in process argv, an xtrace, or a loaded `~/.curlrc`.
Newly granted allows are retried for `IAM_PROPAGATION_TIMEOUT_SECONDS`; remaining
time caps both each probe's `--max-time` and each sleep, and a probe that is
still denied exits 20 as "IAM has not converged", while a token/API/JSON error
fails immediately. `VERIFY_EFFECTIVE_IAM=0` skips the matrix only after a manual
verification; the script prints the exact matrix. `MODE=verify-only` runs every
validation without creating keys or bindings.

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
   `decryptDualEnvelope` using that format's AAD (no AAD for a legacy Wave 2 RSA
   row), encrypt with the new-format AAD from the table, and write only if the
   row still holds the value that was read:

   ```sql
   UPDATE <table> SET <column> = $new
    WHERE id = $id AND <column> = $old
   ```

   Zero rows updated means a concurrent write won; re-read the row. Never
   overwrite a newer ciphertext with a re-wrap of an older one.

5. **Verify:** for each column, validate and unwrap every stored value and every
   nested leaf (section 6). The legacy count must be zero, and the KMS audit log
   must show the expected decrypt principals.
6. **Contract:** after the agreed quiet period with zero legacy rows and a
   visible audit trail, remove the RSA private key from each migrated reader's
   configuration, then delete the retired key material. Do **not** destroy
   `AGENT_ENV_VARS_PRIVATE_KEY` after Wave 2. Three transports share it today:
   `apps/web/src/lib/kiloclaw/encryption.ts` encrypts KiloClaw secrets and
   `services/kiloclaw/src/gateway/env.ts` decrypts them; and
   `apps/web/src/lib/byoc/aws-connection.ts` seals `put_secret` payloads with the
   shared public key while `services/cloud-agent-next/src/byoc/aws-ec2-setup.ts`
   decrypts them with the shared private key. Migrate both transports, or keep
   their key binding, before removing `cloud-agent-next`'s access. Retire only
   the migrated readers' access to the shared keypair. Removing keys before every
   row and leaf is re-wrapped makes those rows unreadable permanently.

### Audit-log gate

Cloud KMS `DATA_READ` audit logging is not on by default. Before using the audit
log as retirement evidence, make one known synthetic decrypt with a known
service account, then read the log for that principal and CryptoKey:

```sh
gcloud logging read \
  'protoPayload.serviceName="cloudkms.googleapis.com" AND protoPayload.methodName="Decrypt"' \
  --project="$KILO_GCP_PROJECT" --limit=5 --format=json
```

If the synthetic decrypt is absent, enable `DATA_READ` on the
`cloudkms.googleapis.com` audit config for the project first. An audit log with
no known event is not evidence of zero legacy reads.

### Web BYOC read-without-decrypt prerequisite (Wave 2)

`apps/web` transports BYOC credential envelopes to the Worker without decrypting
them: `decodeVercelConnection` parses the stored keyed envelope, and the AWS path
forwards `credentials_encrypted` unchanged. Before Wave 2 writes KMS envelopes,
those web-side readers must accept and forward the `gcp-kms-aes-256-gcm` shape
(for example by classifying the envelope instead of parsing only the RSA keyed
wrapper). Otherwise a KMS row becomes an error in web before the Worker can
decrypt it.

### Wave 1 (highest HNDL value) — key `scm-oauth` / `slack-oauth`

| Table and columns | CryptoKey | AAD source |
|:---|:---|:---|
| `user_github_app_tokens.access_token_encrypted`, `refresh_token_encrypted` | `scm-oauth` | `tokenEnvelopeAad` in `apps/web/src/lib/integrations/platforms/github/user-token-envelope.ts` |
| `platform_oauth_credentials.access_token_encrypted`, `refresh_token_encrypted`, `oauth_client_secret_encrypted` | `scm-oauth` | GitLab/Bitbucket OAuth AAD builders in `packages/worker-utils` (per secret kind) |
| `platform_access_token_credentials.token_encrypted` | `scm-oauth` | GitLab personal/project token and Bitbucket workspace AAD builders |
| `slack_oauth_credentials.access_token_encrypted`, `refresh_token_encrypted` | `slack-oauth` | `buildSlackOAuthCredentialAad` |

`platform_oauth_credentials.oauth_client_secret_encrypted` is live: a GitLab
integration with a custom OAuth client stores its client secret there, and the
refresh writer re-encrypts it. It moves with the other OAuth secrets. The dead
column is `kiloclaw_google_oauth_connections.oauth_client_secret_encrypted`.

Move `slack_oauth_credentials` only after the Slack client move or an approved
scoped decrypter exception, because its reader is still `apps/web`.

### Wave 2 — key `byoc-credentials` / `cloud-agent-env`

| Table and columns | CryptoKey | Storage shape | New-format AAD |
|:---|:---|:---|:---|
| `byoc_connections.credentials_encrypted` | `byoc-credentials` | keyed envelope object | write-time BYOC purpose AAD |
| `cloud_agent_environment_vars.value` | `cloud-agent-env` | serialized envelope string, or `{ "network": <envelope> }` | `agent-env-var:v1:<owner_type>:<owner_id>:<key>` or `agent-network-secret:v1:<owner_type>:<owner_id>:<key>` |
| `agent_environment_profile_vars.value` | `cloud-agent-env` | serialized envelope string, or `{ "network": <envelope> }` | `agent-profile-var:v1:<profile_id>:<key>` or `agent-profile-network-secret:v1:<profile_id>:<key>` |
| `agent_environment_profile_mcp_servers.config` | `cloud-agent-env` | jsonb with nested `environment`/`headers` leaves | `agent-profile-mcp:v1:<profile_id>:<server_id>:<section>:<leaf>` |

Environment variables bind the owner, not the environment id. `<owner_type>` is
`user` (from `owned_by_user_id`) or `organization` (from
`owned_by_organization_id`). A setup run copies secret ciphertext verbatim
between a target environment and its draft (draft fork, publish, revert), and
the encrypt-only `apps/web` cannot re-wrap it. The owner is the same on both
sides of every copy, so a copied row still opens. A row moved to another
tenant's environment fails at both Cloud KMS and the local AES-GCM layer. A
personal user id can contain `:`, so `<owner_id>` is the free segment and
`<key>`, an environment-variable name, must not contain `:`.

Outside production the environment/profile/network/MCP writers call
`encryptWithPublicKey(value, key)` with **no AAD** and store the raw envelope or
the `{ "network": ... }` wrapper, and rows written before the Wave 2 writer hold
the same shape. The legacy half of dual-read must therefore call
`decryptWithPrivateKey(envelope, privateKey)` with no AAD for those rows. The
AAD values in the table above are the stable, canonical AAD for the **new KMS
format only**; they are derived from immutable row identity and must not change
between the writer and the backfill.

### Wave 2 writers (`IMP-19` Phase 3)

In production every Wave 2 writer seals with Cloud KMS under the AAD in the
table above and never reads `AGENT_ENV_VARS_PUBLIC_KEY`. A Cloud KMS failure
fails the write; no writer falls back to RSA. Outside production (local,
preview, `env.dev`) the RSA writers stay.

| Writer | Gate | Sealer |
|:---|:---|:---|
| `apps/web` profile, environment, and setup-run routers | `isWebGcpKmsEnabled()` | `agentSecretEncryption()` -> `createWebKmsEnvelopeSealer('cloud-agent-env')` |
| `cloud-agent-next` `/v1` profile and environment writes | `KMS_GCP` bound | `agentSecretEncryptionForWrite` -> `createCloudAgentKmsSealer` (`cloud-agent-env`) |
| `apps/web` BYOC setup and configuration envelopes | `isWebGcpKmsEnabled()` | `sealAwsByocEnvelope` (`byoc-credentials`, `awsEc2SetupEnvelope` / `awsEc2ConfigurationEnvelope` AAD) |
| `apps/web` AWS EC2 `put_secret` values | `isWebGcpKmsEnabled()` | `sealAwsPutSecretValue` (`byoc-credentials`, `awsEc2PutSecretAad`) |
| `apps/web` KiloClaw provision and patch secrets | `isWebGcpKmsEnabled()` | `kiloClawSecretSealer` (`kiloclaw-env`, `@kilocode/kiloclaw-secret-catalog` AAD builders) |

The shared `@kilocode/cloud-agent-profile` services seal before they take a
row or advisory lock: a profile create fixes its profile id first, an MCP server
create fixes its server id first, and a setup run seals its secrets before the
owner lock (`presealSecrets`), so no lock is held across a Cloud KMS round trip.

Every writer bounds a request before its first Cloud KMS call: a setup run
caps its secrets at `ENVIRONMENT_LIMITS.MAX_VARS`, a KiloClaw write at
`MAX_SECRETS_PER_WRITE` (every catalog field plus `MAX_CUSTOM_SECRETS`). At most
`KMS_CALL_CONCURRENCY` (8) seals of one request run at once
(`mapWithKmsConcurrency`), and the first failure starts no further seal.

A KiloClaw secret binds the sandbox its Durable Object opens it with, and the DO
keeps that sandboxId across re-provisions. Every provision, update, and patch
route resolves it the same way (`kiloClawSecretSealer`): a `ki_` row's stored
sandboxId is used as is; a legacy userId-derived row is read back from the DO's
status once per request, because a legacy DO's sandboxId can differ from its
row. A write that seals nothing reads no status. A fresh provision has no
instance until the worker creates one, so in production it refuses secrets and
channels (`PRECONDITION_FAILED`); the caller saves them once the instance exists.

`cloud-agent-next` reports AWS EC2 setup available when either `KMS_GCP` is
bound or `AGENT_ENV_VARS_PRIVATE_KEY` is configured.

Wave 2 rows are larger and more likely to be rewritten concurrently. Use a
smaller batch and the same conditional update.

## 5. Failure handling

| State | Behavior |
|:---|:---|
| Empty | No envelope returns no secret. Never invent or cache an empty secret. |
| Happy | Encrypt, then unwrap or open. Zero the DEK after use, including a cache copy. |
| Retryable (429, 5xx, transport, response body read) | Up to 3 attempts with Retry-After (seconds or HTTP-date) or exponential backoff (capped at 5 s), then `GcpKmsTransientError`. The caller may retry the request. |
| Retryable federated failure (`gcp_unavailable`, or a message without a `gcp_*` code such as `Internal error`, a timeout, or another transport error) | Same bound as other transport failures, then `GcpKmsTransientError`. |
| Non-retryable (401/403) | `GcpKmsAuthError`, one attempt, fail closed. Alert; do not retry. |
| Non-retryable federated refusal (`gcp_exchange_denied`, `gcp_impersonation_denied`, `gcp_delegation_denied`, `gcp_identity_provider_invalid`, or any other `gcp_*` code) | `GcpKmsAuthError`, one attempt, fail closed. Check the WIF provider and impersonation grant. |
| Non-retryable federated misconfiguration (`gcp_host_not_allowed`, `authorization_error`) | `GcpKmsConfigurationError`, one attempt, fail closed. Fix the binding's allowed hosts or identity. |
| Non-retryable (400, AAD mismatch, CRC mismatch) | `GcpKmsRejectedError` or `GcpKmsIntegrityError`, fail closed. Treat as tampering or misconfiguration; log the table and row id only. |
| Redirect (3xx) | Refused as non-retryable. The OAuth exchange and KMS transport both request `redirect: "manual"`. |
| Expired token | Rejected at the token source, the WIF adapter, and the transport before any KMS request. |

The optional DEK cache (`dekCache: { ttlMs, maxEntries }`) is off by default. Its
key is the full `(kmsKeyVersionName, wrappedDek, sha256(AAD))` identity, so a
different AAD or version always forces a fresh unwrap. Entries are wiped on
expiry and eviction; one `unref()`ed `setTimeout` is armed for the earliest
expiry and rescheduled when an earlier entry is stored. The cache clock is the
monotonic `performance.now()` (with an optional injected `now` for tests), so a
backward wall-clock jump cannot extend a DEK's life. The cache **requires** a
runtime whose `setTimeout` supports `unref()`; on Cloudflare Workers the
decrypter refuses `dekCache` rather than retaining a raw DEK without a timer.
Keep the cache off there, or create a request-scoped decrypter without it.
Enable it only for a read-heavy path that repeats the same row on a runtime with
unref support.

## 6. Validation of every storage shape (retirement gate)

A table is ready to retire RSA only when every known shape and every nested leaf
passes a strict schema check **and a real unwrap test**, not merely a scheme
marker. `classifyEnvelope` routes a value; it is not evidence that the value was
migrated (a forged `scheme` with garbage fields classifies as `gcp-kms` and then
fails decryption). The gate must:

1. Parse the column according to its writer: raw serialized envelope string,
   keyed envelope object, `{ "network": <envelope> }` wrapper, or a
   `{ "aws": <ref> }` SSM reference.
2. Filter to rows that actually carry a secret: `is_secret = true` on
   `cloud_agent_environment_vars` and `agent_environment_profile_vars`. Count
   plaintext `is_secret = false` rows separately; they are not envelopes and are
   not blockers.
3. Validate a `{ "aws": ... }` value against `awsNetworkSecretRefSchema` and
   count it as a valid SSM reference, **not** as a blocker. EC2 network secrets
   are not envelopes and must not fail the gate.
4. For MCP jsonb, walk `environment` and `headers` and inspect each value that
   is not a plain string.
5. For every secret envelope leaf, run the real description (strict Zod shape,
   then decrypt with the row's AAD). Block retirement on any `legacy-rsa` leaf,
   any `unknown` leaf, and any shape that validates but cannot unwrap. An
   unrecognized shape is not "already migrated".
6. Record the count per table, per shape, and per leaf path, so a later writer
   cannot reintroduce a legacy envelope unnoticed.

## 7. Tests

Unit tests use a mocked HTTP transport and make no live Cloud KMS call:

```sh
pnpm --filter @kilocode/encryption test
pnpm --filter @kilocode/encryption typecheck
pnpm exec oxlint --config .oxlintrc.json packages/encryption/src
pnpm exec oxfmt --list-different packages/encryption/src
```

The suites cover round-trip encrypt/decrypt through the CryptoKey URL, AAD
mismatch at the local GCM and KMS layers, CRC32C request and response
verification, legacy and KMS dual-read, redirects, retryable versus
non-retryable errors, retry-after seconds and HTTP-dates, bounded cache identity
and expiry, UTF-8 BOM preservation, and the encrypt-only/decrypt-only client
split.
