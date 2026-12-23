# GCP Cloud KMS envelope migration (`IMP-19`)

Status: Phase 4 backfill and strict unwrap verification passed. Phase 5B removes
production RSA read access for Web, Git Token Service, and Cloud Agent Next;
Phase 5C retires KiloClaw production RSA read/write access and legacy Google
setup v1 routes.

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
| `apps/web` (scoped Slack exception, `WEB_SLACK_OAUTH_DECRYPT_EXCEPTION=1`) | same | `slack-oauth` only | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/git-token-service` | Cloudflare Workers `federated_credentials` (`KMS_GCP`, `provider: "gcp"`) -> GCP WIF `cloudflare-workers/kilo-federated` -> `kilo-kms-git-token-service@kilocode.iam.gserviceaccount.com` | `scm-oauth` | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/git-token-service` (refresh writers, `GIT_TOKEN_SERVICE_REFRESH_WRITES=1`) | same | `scm-oauth` | `roles/cloudkms.cryptoKeyEncrypter` |
| `services/cloud-agent-next` | Cloudflare Workers `federated_credentials` (`KMS_GCP`, `provider: "gcp"`) -> GCP WIF `cloudflare-workers/kilo-federated` -> `kilo-kms-cloud-agent-next@kilocode.iam.gserviceaccount.com` | `byoc-credentials`, `cloud-agent-env` | `roles/cloudkms.cryptoKeyDecrypter` |
| `services/cloud-agent-next` (`/v1` writers) | same | `cloud-agent-env` only | `roles/cloudkms.cryptoKeyEncrypter` (`CLOUD_AGENT_NEXT_V1_WRITES=1`, the default); never on `byoc-credentials` or any other key |
| `services/kiloclaw` | Cloudflare Workers `federated_credentials` (`KMS_GCP`, `provider: "gcp"`) | `kiloclaw-env` only | `roles/cloudkms.cryptoKeyDecrypter` |

`apps/web` is encrypt-only on `scm-oauth`, `byoc-credentials`, `cloud-agent-env`,
and `kiloclaw-env`: it holds no decrypter binding there, so a web compromise can
write new credentials but cannot read existing SCM, BYOC, agent-env, or KiloClaw
rows. The one approved exception is `roles/cloudkms.cryptoKeyDecrypter` on
`slack-oauth` alone (`WEB_SLACK_OAUTH_DECRYPT_EXCEPTION=1`, the default), because
the Slack Web API client still runs in `apps/web`. It is scoped twice: the IAM
binding exists on `slack-oauth` only, and the script's matrix fails if Web can
decrypt any other key; in code, `apps/web/src/lib/gcp/kms-envelope.ts` exports
only `createWebSlackKmsDecrypter`, which takes no key name and is built only on a
confirmed Vercel production deployment.

`git-token-service` refreshes rotated GitHub, GitLab, and Bitbucket credentials
and writes them back (for example `gitlab-oauth-credential-refresher.ts` writes
the access token, refresh token, and a custom client secret). It holds
`cryptoKeyEncrypter` on `scm-oauth` (`GIT_TOKEN_SERVICE_REFRESH_WRITES=1`, the
default), so with `KMS_GCP` bound every refresh writes a `gcp-kms` envelope.

Every refresh wraps its new DEKs (`GcpKmsEncrypter.prepareSeal`) and unwraps the
stored refresh token (and a GitLab custom client secret) before it claims the
refresh lease, outside any transaction, so the lease window covers only the provider
exchange and the local commit. Under the claim lock the row must still store the
exact ciphertexts that were unwrapped; a row that changed gives the lease back.
GitHub refresh tokens are single-use and GitLab and Bitbucket rotate theirs, so a
Cloud KMS failure after the exchange would discard the rotated grant.
When the pre-wrap fails, the refresh claims no lease, never calls the provider, and
leaves the stored generation untouched. The commit transaction then seals locally
with AES-256-GCM and makes no Cloud KMS call under its lock; each prepared DEK is
one-shot and zeroed after use or abort. A GitHub disconnect prepares its writer and
unwraps the stored access and refresh tokens from an unlocked read before it opens
its transaction, and revokes with the access token its refresh returned; only a row
that changed in between is unwrapped again.

### Wave 1 readers (`IMP-19` Phase 2)

Phase 2 routed readers on `classifyEnvelope` before loading an RSA key. A
`gcp-kms` row decrypts with the row's existing AAD and never falls back to RSA.
Phase 2 still accepted RSA; Phase 5B drops that path in production.

### Wave 1 writers (`IMP-19` Phase 3)

`scm-oauth` and `slack-oauth` writers seal under Cloud KMS with the readers' exact
AAD builders: `apps/web` on a confirmed Vercel production deployment, and
`git-token-service` refreshes wherever `KMS_GCP` is bound. Neither path loads an
RSA public key, and a KMS failure fails the write closed with no RSA fallback.
Elsewhere (local, preview, tests) the RSA writers are unchanged. `apps/web`
writers seal before they open a transaction or take an advisory or row lock (the
Slack install callback seals before the workspace installation lock). When a
concurrent writer moved the credential id or version in between, the locked write
throws `StaleCredentialSealError` and the whole write seals again outside the
lock, up to two attempts; no Cloud KMS call ever runs under a lock.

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

The Slack Web API client still runs in `apps/web` and reads
`slack_oauth_credentials`, so the `slack-oauth` writer depends on the scoped
`cryptoKeyDecrypter` exception above. Revoke it (`WEB_SLACK_OAUTH_DECRYPT_EXCEPTION=0`)
only after that client moves to a Worker.

The Workers authenticate with Cloudflare Workers native `federated_credentials`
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
| `GIT_TOKEN_SERVICE_REFRESH_WRITES` | Optional, default `1` grants `git-token-service` the `scm-oauth` encrypter its refresh writers use; `0` forbids it |
| `WEB_SLACK_OAUTH_DECRYPT_EXCEPTION` | Optional, default `1` grants `apps/web` the decrypter on `slack-oauth` only; `0` forbids it. Web decrypt stays denied on every other key either way |
| `CLOUD_AGENT_NEXT_V1_WRITES` | Optional, default `1` grants and verifies the `cloud-agent-env` encrypter for `CLOUD_AGENT_NEXT_SA_EMAIL` (its `/v1` writers); `0` forbids it. The encrypter stays forbidden on `byoc-credentials` and every other key |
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
   visible audit trail, remove each migrated reader's access to the RSA private
   key. Do not destroy shared key material until every consumer has migrated.
   Removing a key before every required read and write path has migrated can
   strand data permanently.

### Phase 4 completion and Phase 5B contraction

The Phase 4 production backfill migrated every selected legacy envelope with no
conflicts or errors. A separate strict production gate opened every stored KMS
envelope in Slack, SCM, Cloud Agent, and KiloClaw, and found no legacy or unknown
envelopes. The full IAM matrix then confirmed the temporary Cloud Agent Next
encrypt grant on `byoc-credentials` and the temporary KiloClaw encrypt grant on
`kiloclaw-env` were revoked.

Phase 5B removes the backfill routes, operator workflow entry, and STS scopes.
Production readers reject legacy RSA without looking up the retired keys in STS.
Local, preview, and test RSA paths remain available outside the production KMS
gate. STS no longer grants these RSA secrets to the migrated workloads:

- `web`: `SLACK_CREDENTIAL_KEYSET_JSON` (Slack OAuth uses `slack-oauth`).
- `git-token-service`: `BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY`,
  `USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY`, and
  `USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS` (SCM credentials use `scm-oauth`).
- `cloud-agent-next` (`byoc-credentials`): production BYOC readers fail closed on
  legacy RSA when `KMS_GCP` is bound (Postgres is 100% Cloud KMS with zero Durable
  Object snapshots).
- `kiloclaw`: `google-setup:v2` uploads to `apps/web` (`POST /api/kiloclaw/google-credentials`),
  `GET /api/admin/public-key` and `POST /api/admin/google-credentials` return `410 Gone`,
  and production readers and writers fail closed on legacy RSA when `KMS_GCP` is bound.
  `AGENT_ENV_VARS_PRIVATE_KEY` is retired from production `kiloclaw`.

Only one workload retains `AGENT_ENV_VARS_PRIVATE_KEY` temporarily after Phase 5C,
so the shared key is not destroyed yet:

- `cloud-agent-next` (`cloud-agent-env` pre-cutover DO snapshots only):
  pre-cutover `SessionDO` (`registration.credentials`), `WorkspaceDO` authority
  records, and `SandboxDO` (`routes.credential_source`, `network_secret_grants`)
  copied profile, MCP, and network secrets by value before Phase 3/4. All fresh
  caller-supplied and Postgres-resolved configurations (tRPC session preflight,
  `POST /v1/.../chats`, `POST /v1/.../workspaces` grant replacement, and
  `EnvironmentBuild`, whose `BUILD_DEADLINE_MS` is 30 minutes and drained hours
  after Phase 4) reject legacy RSA when `KMS_GCP` is bound. Only opted-in
  persisted-snapshot readers — resumed pre-cutover `SandboxDO` routes/grants and
  authority-checked child or worktree-sibling registrations inheriting an
  already-persisted pre-cutover workspace snapshot — retain the fallback and log
  `[cloud-agent-kms] legacy_rsa_decrypt_used` on hit. Because STS delivers the
  full workload bundle, `AGENT_ENV_VARS_PRIVATE_KEY` stays in the
  `cloud-agent-next` STS policy as an explicit temporary exception. Retirement
  requires an explicit inventory + rewrap or an enforced expiry cutoff covering
  dormant resumable sessions, worktree siblings, and inherited workspace
  profiles, with `[cloud-agent-kms] legacy_rsa_decrypt_used` telemetry as
  supporting evidence only (not a standalone retirement gate).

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

`slack_oauth_credentials` moves under the approved `slack-oauth` decrypter
exception for `apps/web` (section 2), because its reader is still `apps/web`.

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

`cloud-agent-next` reports AWS EC2 setup available with `KMS_GCP` bound in
production or `AGENT_ENV_VARS_PRIVATE_KEY` configured outside production.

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

The optional DEK cache is off by default. Its key is the full
`(kmsKeyVersionName, wrappedDek, sha256(AAD))` identity, so a different AAD or
version always forces a fresh unwrap. Entries are wiped on expiry, eviction,
and invalidation; the cache copies DEKs on both `set` and `get`, so a caller
zeroing its copy never mutates the stored DEK. The cache clock is the monotonic
`performance.now()` (with an optional injected `now` for tests), so a backward
wall-clock jump cannot extend a DEK's life.

`dekCache: { ttlMs, maxEntries }` creates a per-decrypter cache that arms one
`unref()`ed `setTimeout` for the earliest expiry and reschedules it when an
earlier entry is stored. It **requires** a runtime whose `setTimeout` supports
`unref()`; on Cloudflare Workers the decrypter refuses `dekCache` rather than
keeping a Node timer alive. Enable it only for a read-heavy path that repeats
the same row on a runtime with unref support.

For runtimes without timer `unref`, callers can share a bounded store created by
`createGcpKmsDekCache` and pass it as `dekCacheStore` (mutually exclusive with
`dekCache`). It arms one runtime timeout for the earliest expiry and calls
`unref()` only where the runtime provides it. If the runtime exposes no timer,
or a Workers runtime timer does not outlive the invocation that armed it,
expiry is enforced lazily on the next read or write. An idle isolate can then
retain at most `maxEntries` DEKs until that next access or isolate eviction;
that residency is accepted only for the shared git-token-service cache
(5-minute TTL, at most 1,024 entries, process-local memory, never persisted).
The git-token-service invalidates the old entry whenever a credential is
replaced, rotated, revoked, or removed, including conditional-write races. The
decrypter shape-validates a supplied store and rejects a non-32-byte DEK with a
`GcpKmsFormatError`.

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
5. For every secret envelope leaf, run the real decryption (strict Zod shape,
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
