# Panic-button runbooks

Four kill switches for the incidents that must not wait for a design discussion. Every command is
copy-paste ready; values are environment variables or the incident's own record, never a literal
secret, account id, email address or IP address. Run each step in order and paste the commands and
their output into the incident record.

**Before any runbook:** open the incident record, name the incident commander, and post the start
in `#security-incidents`. Every runbook below is either reversible (a deployment or route can be
restored) or marked irreversible. Do not skip the verification step: a kill switch that silently
did nothing is worse than no kill switch.

| Runbook | Use when | Reversible |
|---|---|---|
| 1. Signing-key emergency revocation | An STS or UTS token-signing key may be compromised | Yes (new keys mint automatically) |
| 2. Developer/admin laptop purge | A laptop with a privileged session is lost, stolen or suspected compromised | No (sessions are gone) |
| 3. Tier-0 secret compromise | `NEXTAUTH_SECRET`, `CLOUDFLARE_MINTING_TOKEN`, `KILOCODE_MAINTAINER_APP_PRIVATE_KEY`, `KWF_PUBLISHER_APP_PRIVATE_KEY` or a Postgres DSN leaked | No (old values stay dead) |
| 4. Workload containment | A deployed Worker or Vercel deployment is serving attacker-controlled behaviour | Yes (previous version is restored) |

---

## 1. Signing-key emergency revocation

Tokens are expiry-bound: verifiers do no per-token revocation lookup. Removing the `kid` is the
only recall. STS service tokens (issuer `sts.kilo-sts.dev`) and UTS access tokens
(issuer `uts.kiloapps.io`) have separate key rings and separate switches.

### 1a. STS service-token `kid`

1. Read the exposed `kid` from the token header, or list the served keys:

   ```sh
   curl -fsS https://sts.kilo-sts.dev/.well-known/jwks.json | jq -r '.keys[].kid'
   ```

2. Add the `kid` to the production `TOKEN_SIGNING_KIDS_REVOKED` comma list in
   `services/sts/wrangler.jsonc` (top level is production).
   Keep every existing entry. Open a PR titled `fix(sts): revoke signing kid <kid>` and merge to
   `main`; `deploy-workers.yml` deploys STS and the key-set object rebuilds for the new list.
3. Verify the key is gone and a new one is signing:

   ```sh
   curl -fsS https://sts.kilo-sts.dev/.well-known/jwks.json | jq -r '.keys[].kid'
   # The revoked kid is absent, and a fresh token's header names another kid.
   ```

4. Confirm the audit trail: in Axiom `kilo-audit`, query `ai.kilo.sts.token_key.revoked` for the
   `kid`. If the current key was revoked, the signer also replaced its `next` key; both removals
   are in the event.
5. If the compromised key was the workload's own credential, also remove the workload's policy
   grant (`services/sts/policy/<workload>.yaml`) in the same or a follow-up PR.

Worst-case acceptance window: a verifier holds a removed key for at most 5 minutes, and a token
signed just before removal lives at most its remaining lifetime (up to 300 seconds). Treat the key
as unsafe for 10 minutes after the deploy.

### 1b. UTS access-token `kid`

For a compromised UTS access-token signer, use `POST /internal/keys/revoke-kid` on
`uts.kiloapps.io`, not the STS service-token procedure in 1a or the shared-secret rotation in
3a. The route removes the key from its signer object at once, writes the revocation-feed entry
(`revokeUntil`), audits the removal, and alerts. It accepts a public `kid` only, and the caller
must hold the staff scope `uts:keys.revoke-kid` (audience `uts`), which is minted after a passkey
step-up and held only by a browser session of the admin console. No static secret can call it.

Each signer `<nn>` holds two private key rings, each with its own `current` and `next` key:

- `uts-token-<nn>-…` signs access tokens, and the ID and Logout Tokens of most OIDC clients;
- `uts-oidc-<nn>-…` (`ES384`) signs the ID and Logout Tokens of clients that ask for `ES384`.

The same route and admin page remove a key of either ring. Removing a key of one ring leaves the
other ring unchanged.

1. Open `/admin/signing-keys` in the admin console and submit the exposed `kid` with a short
   reason. The operator signs into `/admin` and completes the passkey step-up; the page calls the
   guarded Web `@admin` mutation `admin.signingKeys.revoke` on the signing-keys router, which
   performs the dual-credential UTS call for you. The two credentials it presents are:

   - `Authorization: Bearer <STS web token>` — the short-lived service token Web mints for the
     `uts:keys.revoke-kid` scope after the admin step-up;
   - `X-Uts-Staff-Authorization: Bearer <stepped-up UTS staff token>` — the UTS staff token the
     guard mints for the same browser session.

   Never put either token in the incident record or a shell history. The direct `curl` below is
   **break-glass only** (the Web mutation is unavailable): mint both tokens on an authorized host
   through the admin console, and send the two headers exactly as shown. The UTS route refuses a
   call with only one.
2. Read the exposed `kid` from the token header, or from the feed Worker's key set on
   `uts-feed.kiloapps.io` (the same public set UTS verifiers read):

   ```sh
   curl -fsS https://uts-feed.kiloapps.io/.well-known/jwks.json | jq -r '.keys[].kid'
   ```

3. **Single-key compromise:** remove that one `kid` (current or next). If it was the current key,
   the signer promotes its published next key and creates a fresh next key; verify the fresh next
   `kid` appears on the feed before treating the rotation as settled.
4. **Exposed signer storage:** ALWAYS remove `next` first. Wait 5 minutes 17 seconds and verify
   the fresh replacement next `kid` is listed at
   `https://uts-feed.kiloapps.io/.well-known/jwks.json`; only then remove `current` (the second
   removal signs with the replacement created by the first). Never remove current first.
   The exposed storage holds BOTH rings of that signer, so do this for `uts-token-<nn>-…` and for
   `uts-oidc-<nn>-…`: four removals in total. The two rings are independent, so remove both `next`
   keys first, wait once, then remove both `current` keys.

   ```sh
   # Direct UTS call; the guarded Web admin path makes this call for you.
   # Both credentials are required: the STS web token proves the Web workload, and the
   # UTS staff header proves the stepped-up operator. One without the other is refused.
   curl -fsS -X POST https://uts.kiloapps.io/internal/keys/revoke-kid \
     -H "Authorization: Bearer $STS_WEB_TOKEN" \
     -H "X-Uts-Staff-Authorization: Bearer $UTS_STAFF_TOKEN" \
     -H 'content-type: application/json' \
     -d "{\"kid\":\"$KID\"}"
   ```

   A `200` names the `kid`, its signer and `revokeUntil` (epoch milliseconds). Repeat for the
   `current` `kid` of a ring only after the feed lists that ring's new next `kid`.
4. Verify: the `kid` is absent from `https://uts-feed.kiloapps.io/.well-known/jwks.json`, and in
   Axiom the `uts` stream carries the
   `kid`-kind revocation entry. Kilo verifiers reject a token signed by the removed key within the
   feed's head age (60 seconds in production).
5. OIDC relying parties do not read the revocation feed. They drop a removed key, of either ring,
   only when they next fetch the key set. The key set allows caching for 5 minutes, but a relying
   party can keep its copy longer. Until then it accepts an ID or Logout Token forged with the
   exposed key: tell the affected relying parties to refresh their key set.

### If a runbook step fails

Do not retry blindly. Capture the command's exit code and the route's response code in the
incident record, then escalate to the on-call platform engineer. A failed removal is not a
reason to leave the key live: revoke the workload grant (STS) or end the account sessions (UTS)
as the next-best containment while the key removal is fixed.

---

## 2. Compromised developer/admin laptop: full session purge

Order matters: revoke the strongest credential first, then the sessions that could re-mint it.
Run every provider, not just the one you believe was used.

### 2a. Google Workspace (identity root)

1. Suspend the account (this blocks new sign-ins and Google OAuth):

   ```sh
   # Admin console: Directory > Users > $USER > More options > Suspend user
   ```

2. Sign the account out of every device:

   ```sh
   # Admin console: Directory > Users > $USER > Security > Sign out of all sessions
   ```

3. Revoke every third-party OAuth grant the account holds:
   `Admin console > Directory > Users > $USER > Security > Third-party apps > revoke all`
   (the per-user Security page; org-wide API controls are not a per-user revocation).
4. Revoke every first-party Kilo session for the account: browser sessions, API tokens, and device
   sessions. Use `prod-operator-script.yml` with `revoke-device-sessions-for-secret-rotation` for
   device sessions, and revoke the account's Kilo API tokens and passkeys from the admin console
   (`/admin` account view) or the user's profile. A Google suspension does not end a Kilo session
   cookie or a minted device token.
5. Record the suspension time. Any Google-issued credential minted before it is treated as
   exposed until it expires or is rotated.

### 2b. Infisical EU (secret custody)

1. Remove the account from the organization:
   `Organization > Members > $USER > Remove`.
2. Revoke the account's sessions and identity tokens: `Organization > Settings > Sessions` (or ask
   the account owner to sign out everywhere), then `Organization > Access > Identities` and delete
   any identity the account created.
3. Rotate every secret the account could read since its last known-good sign-in. The STS bundle
   policies (`services/sts/policy/*.yaml`) name the readers; rotate in Infisical and let the
   refresher publish (at most 10 minutes), then verify the consuming Worker on Axiom.
4. Confirm no `/ci/minting` secret was read by the account: the folder grant is limited to the
   minting identity, and a read would appear in the Infisical audit log. The scheduled exporter
   (IMP-04) archives that log to R2 and forwards it to `kilo-audit`.

### 2c. GitHub

Use an organization owner token; never a personal token from the compromised laptop.

```sh
gh api -X DELETE "/orgs/Kilo-Org/members/$GITHUB_USER"
gh api -X PUT "/orgs/Kilo-Org/blocks/$GITHUB_USER"
```

GitHub does not let an organization admin revoke another user's personal access tokens or SSH
keys; removing the organization membership and blocking the account is the org-level action that
cuts organization resources. Then:

- revoke the account's personal access tokens, SSH keys and active sessions from the account's own
  `Settings > Sessions` (the account owner or a support-assisted sign-in must do it);
- revoke a known installation token directly, authenticated with that token:

  ```sh
  curl -fsS -X DELETE -H "Authorization: Bearer $INSTALLATION_TOKEN" \
    https://api.github.com/installation/token
  ```

  When the token value is unavailable, **suspend the installation** (App settings → Installations
  → Suspend). Suspension stops new mints, but an already-issued token can stay valid until its
  one-hour expiry, and that expiry is the only bound on it; verify whether the token still works
  (an API call with it) rather than assuming suspension revoked it, record the residual expiry,
  and rotate the Kilo Maintainer App key as well (runbook 3c);
- confirm the account is not a member of any team holding `actions: write`, `contents: write` or
  environment approval rights.

### 2d. Cloudflare

1. Remove the member:

   ```sh
   curl -fsS -X DELETE \
     "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/members/$CF_MEMBER_ID" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN"
   ```

2. Revoke every API token the account created. `GET /accounts/$CF_ACCOUNT_ID/tokens` is
   paginated (`page`, `per_page`), and each row names `creator_email_at_creation` (not a live
   `created_by` object) and `value`-less metadata; walk every page and delete each token whose
   `creator_email_at_creation` matches the account. Also revoke the account's **user-owned** API
   tokens: `GET /user/tokens` returns only the caller's own tokens, so a support operator must
   use the dashboard's `My Profile > API Tokens` as that account, or the account owner must do it.

   ```sh
   curl -fsS -X DELETE \
     "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/tokens/$CF_TOKEN_ID" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN"
   ```

3. Roll the account's Global API Key and the member's user API keys from the dashboard
   (`My Profile > API Tokens`), and end all dashboard sessions for the member.
4. Check Workers, routes, DNS and Access applications for changes the account made during the
   exposure window (Cloudflare audit log, `kilo-audit` if Logpush is configured).

### 2e. Vercel

1. Remove the member from the team: `Team Settings > Members > $USER > Remove`.
2. Revoke the member's tokens. Personal, team-scoped and project-scoped Vercel access tokens are
   all managed under the **individual owner's** `Account Settings > Tokens` page (there is no Team
   Settings token inventory): team removal does not touch them. If the owner is unreachable, ask
   Vercel support to revoke them; until then, record the residual access and rotate every project
   secret the tokens could read.
3. Review `Deployments` and `Project Settings > Environment Variables` for changes in the exposure
   window. Rotate any secret value the member could read, then redeploy.

### 2f. Supabase

1. Remove the member from the organization and every project.
2. Reset the database password (`Project Settings > Database > Reset database password`) and
   update Infisical `/shared/POSTGRES_URL` and the read-replica URLs. Follow runbook 3d.
3. Revoke the member's personal access tokens and rotate `SUPABASE_SERVICE_ROLE_KEY` if the member
   could read it.

### 2g. Close

The laptop purge is complete only when every provider above reports the account removed or every
session revoked, each rotated secret has propagated, and the account's **Kilo first-party**
browser sessions, API tokens and device sessions are revoked. The admin guard checks the Kilo
browser-session pepper, not the Google session: a suspended Google account does not end a Kilo
cookie or a minted device token. Attach the provider responses, the Kilo revocation evidence and
the Axiom timestamps to the incident record. The laptop is not returned to service until it is
wiped.

---

## 3. Tier-0 secret compromise

Rotate in this order for each secret: **new value live → consumers verified → old value revoked.**
Never delete the old value first: that is a self-inflicted outage. Record the propagation window
in the incident.

### 3a. `NEXTAUTH_SECRET` (legacy HS256 credentials)

Blast radius: legacy cookies, API tokens and assertions that still use this shared secret.
Rotation invalidates those signatures and can require affected users to sign in again.
That is expected and acceptable during a compromise. Rotation does not revoke UTS access tokens,
STS service tokens or their signing keys. Use 1b or 1a respectively for a compromised asymmetric
signer. Keep any deployed Worker fallback copies in sync with the STS bundle during rotation;
do not roll back to the compromised value.

1. Rotate through the approved Infisical EU workflow. The value is generated into a pipe, never
   printed, and never placed on a command line. The project, environment and path are explicit:

   ```sh
   set -euo pipefail
   openssl rand -base64 48 \
     | jq -Rs '{workspaceId: env.INFISICAL_PROJECT_ID, environment: "prod", secretPath: "/shared",
                secretValue: ., type: "shared"}' \
     | curl -sS --fail-with-body -X PATCH \
         "https://eu.infisical.com/api/v3/secrets/raw/NEXTAUTH_SECRET" \
         -H "Authorization: Bearer $INFISICAL_TOKEN" \
         -H 'content-type: application/json' --data-binary @- \
     | jq -e '(.secret | select(.id != null and .version != null)) | {id: .id, version: .version}'
   ```

   `set -euo pipefail` plus `curl --fail-with-body` makes any non-2xx response exit non-zero,
   and the `jq -e` fails an approval-only or partial response. The last stage prints only the
   secret id and version.

   Use PATCH (update), not create-only POST. The final `jq` prints only the secret id and version:
   `secretValue` never appears on stdout or in the incident record.

   `INFISICAL_PROJECT_ID` is the EU production project and `INFISICAL_TOKEN` a short-lived
   operator token. The value never appears in argv, stdout or the incident record. The CLI
   equivalent, when the CLI is configured, is `infisical secrets set --file <0600 dotenv> --projectId
   "$INFISICAL_PROJECT_ID" --env=prod --path=/shared`; never pass the value as an argument.

2. Write it to Infisical EU `/shared/NEXTAUTH_SECRET` (production project, production
   environment). Keep the old value in a temporary `NEXTAUTH_SECRET_PREVIOUS` entry only if a
   staged rollback is required; delete that entry at close.
3. Wait for the STS refresher: the `*/5` cron and the deploy webhook publish within 10 minutes.
   `web` revalidates its bundle with `If-None-Match`; a bundle older than 8 minutes is served
   marked stale, so a 10-minute wait covers every isolate.
4. Verify that legacy verifiers reject an old signature and accept a fresh credential. Check
   that unaffected UTS and STS callers still authenticate and `/api/auth/*` shows no new 500s.
5. Revoke the old value from Infisical (it is now unused). Rotate `CRON_SECRET` and
   `INTERNAL_API_SECRET` too if the same exposure could read them.
6. Revoke every device session the old signing key protected, not only the browser cookies:
   dispatch `prod-operator-script.yml` with `revoke-device-sessions-for-secret-rotation` and the
   mandatory cutoff in both modes. A stolen `NEXTAUTH_SECRET` also signs device and native session
   material, so cookies alone are not a complete purge.

   ```sh
   gh workflow run prod-operator-script.yml -f script_id=revoke-device-sessions-for-secret-rotation \
     -f mode=dry-run -f reason=secret_rotation \
     -f args_json='["--created-before","<ISO-UTC cutoff from the incident>"]'
   # inspect the counts, then the same args with -f mode=apply
   ```

### 3b. `CLOUDFLARE_MINTING_TOKEN` (CI deploy-token minting)

Blast radius: the account-scoped token `DeployTokenDO` uses to create per-job Cloudflare deploy
tokens. It is stored only in `/ci/minting`, readable only by the `minting` identity.

1. Create a replacement Cloudflare API token with the account permissions the deploy-token object
   needs (Account API Tokens Write; Workers Scripts Write, Workers Containers Write, Workers
   Routes Write on the deploy zones). Use the narrowest scope that still mints the CI grants.
2. Write it to Infisical EU `/ci/minting/CLOUDFLARE_MINTING_TOKEN`.
3. `DeployTokenDO` caches the value in memory for 4 minutes. Wait 4 minutes for it to expire; no
   Worker deploy is required. A creation `401` is the credential-refused signal: it invalidates
   the cached credential immediately (the next mint re-reads Infisical) and starts a credential
   hold. A creation `403` can refuse only that request (for example, a permission group outside
   the minting token's policy), so it neither invalidates the cached value nor starts a hold.
4. Verify with one CI deploy job: the job receives a token and the mint succeeds
   (`ai.kilo.sts.deploy_token.minted` in `kilo-audit`). An
   `ai.kilo.sts.deploy_token.mint_failed` with `outcome: 'refused'` and `httpStatus` 401 means
   Cloudflare refused the minting credential (which is invalidated and held, not still cached);
   a `httpStatus` 403 may be specific to the requested permission group and does not by itself
   prove a stale cached credential.
5. Revoke the old Cloudflare token in the dashboard (`Manage Account > Account API Tokens`) and
   confirm a second deploy still mints.

### 3c. GitHub App minting keys (`KILOCODE_MAINTAINER_APP_PRIVATE_KEY`, `KWF_PUBLISHER_APP_PRIVATE_KEY`, `KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY`)

Blast radius:

- `KILOCODE_MAINTAINER_APP_PRIVATE_KEY` (`Kilo Maintainer` App): minting installation tokens against
  `Kilo-Org/kilocode`, `Kilo-Org/cloud`, `Kilo-Org/kilo-marketplace`, `Kilo-Org/kilocode-legacy`.
- `KWF_READONLY_APP_PRIVATE_KEY` (`kilo-kwf-readonly` App): minting strictly read-only
  single-repository installation tokens for KWF workloads against `Kilo-Org/cloud`,
  `Kilo-Org/bouncer`, `Kilo-Org/kilocode`.
- `KWF_PUBLISHER_APP_PRIVATE_KEY` (`kilo-kwf-publisher` App): minting write-scoped publisher
  installation tokens against `Kilo-Org/cloud`, `Kilo-Org/bouncer`, `Kilo-Org/kilocode`.
- `KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY` (`kilo-release-committer` App): minting `contents: write`
  tokens against `Kilo-Org/kilocode` only (with `main` and `v*` tag ruleset bypass for `publish.yml` `release-push`).
- `KILO_ENV_SYNC_APP_PRIVATE_KEY` (`kilo-env-sync` App): minting `actions_variables: write` tokens
  for centralized non-secret GitHub Actions repository variable sync (zero code/PR/secret/workflow access).
- `KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY` (`kilo-kwf-gh-runner` App): minting `actions: write` and
  `organization_self_hosted_runners: write` tokens for `kwf-webhook` on `Kilo-Org/cloud` only
  (GCP Spot GitHub Actions runner JIT registration; zero repo `administration`/`contents`/`workflows` access).
- `KILO_INFRA_GITHUB_APP_PRIVATE_KEY` (`kilo-infra-github` App): read access to administration
  settings, workflow logs, artifacts and environments of `Kilo-Org/cloud`, `Kilo-Org/bouncer`,
  `Kilo-Org/byok_lambda` and `Kilo-Org/kilo-workflow`, plus organization members and teams.
  No write access.

1. Open the affected GitHub App's settings (`Kilo Maintainer`, `kilo-kwf-readonly`,
   `kilo-kwf-publisher`, `kilo-release-committer`, `kilo-env-sync`, `kilo-kwf-gh-runner`, or
   `kilo-infra-github`) → `Key pairs` → `New key`. Download the PEM once.
2. Write it to Infisical EU under `/ci/minting/<APP_PRIVATE_KEY_SECRET>`
   (`KILOCODE_MAINTAINER_APP_PRIVATE_KEY`, `KWF_READONLY_APP_PRIVATE_KEY`,
   `KWF_PUBLISHER_APP_PRIVATE_KEY`, `KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY`,
   `KILO_ENV_SYNC_APP_PRIVATE_KEY`, `KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY`, or
   `KILO_INFRA_GITHUB_APP_PRIVATE_KEY`; keep `/shared/KILOCODE_MAINTAINER_APP_KEY` only while a
   legacy caller still reads it).
3. `GithubAppTokenDO` reads `/ci/minting/<APP_PRIVATE_KEY_SECRET>` directly from Infisical through
   a per-installation `MintingSecretCache` with a 4-minute TTL (`MINTING_CREDENTIAL_CACHE_MS`), so a
   rotated key is picked up on the next mint after that cache expires. A GitHub `401` invalidates
   the cached key immediately together with the cached App JWT. `github-app-relay` does not hold
   or cache the private key, and there is no 10-minute STS bundle wait for this credential.
4. Verify: `POST https://sts.kilo-sts.dev/v1/ci/github-app-token` with a granted caller returns an
   installation token, and `ai.kilo.sts.github_app_token.minted` appears in `kilo-audit`.
5. Delete the old private key in that GitHub App's settings. Delete any legacy `/shared` copy if it
   is no longer granted by any policy.
6. Suspend every installation of that App that minted a token during the exposure window (App
   settings → Installations → Suspend). Suspending refuses new tokens immediately; a token minted
   before the suspension stays valid until its one-hour expiry, so record that residual expiry and
   treat the installation as untrusted until it passes. Review the installation repositories and
   permissions, and check the GitHub audit log for installation-token minting in the exposure
   window.

### 3d. Postgres DSNs (`POSTGRES_URL`, read replicas)

Blast radius: every `apps/web` query, the operator scripts, and any Worker reading a DSN through
STS. Read replicas have their own credentials. A DSN contains a password, so it never appears on a
command line, in shell history, or in the incident record: use a `0600` `PGPASSFILE` created by
the controlled operator runner, or the runner's own lease, and pass only `PGHOST`/`PGUSER`/
`PGDATABASE` on the command line.

Before revoking the old credential, create and verify a replacement login so revocation does not
become a self-inflicted outage: keep the old login alive while the new one serves traffic, and
revoke the old login only after the app and every Worker read the new value.

1. Create a replacement login (or reset the password of a new dedicated login) in Supabase. Store
   it directly in Infisical; never in a shell history or the incident record.
2. Publish the replacement DSN in Infisical EU `/shared/POSTGRES_URL` (and the replica URLs only
   if their passwords changed), wait ≤10 minutes for the STS bundle, and verify on **fresh**
   connections before disabling anything: `/api/health` is green and a real DB-backed request
   succeeds, Axiom shows no `password authentication failed`, and the database reports live
   connections under the replacement login:

   ```sh
   psql -X -c "select count(*) from pg_stat_activity where usename = '$NEW_LOGIN';"
   ```
3. Disable the compromised login before ending its sessions:

   ```sh
   # As the database admin, with PGPASSFILE set (no DSN on the command line):
   psql -X -c "alter role $COMPROMISED_LOGIN nologin;"
   ```
4. Terminate only that login's backends:

   ```sh
   psql -X -c \
     "select pg_terminate_backend(pid) from pg_stat_activity where usename = '$COMPROMISED_LOGIN' and pid <> pg_backend_pid();"
   ```
5. Verify a fresh connection with the old credential fails: a wrong password is SQLSTATE `28P01`
   (`invalid_password`), while a `NOLOGIN` role fails with `role "$COMPROMISED_LOGIN" is not
   permitted to log in` (SQLSTATE `28000`); `psql` exits with status 2 in both cases. The app must
   still serve on the replacement. Only then revoke the old secret in Infisical. If a Worker holds
   a pooled connection, redeploy it; a stale instance must not keep serving on the disabled login.
6. Read-replica DSNs follow the same Infisical update and STS bundle propagation steps in 1-5.
   `DB_MIGRATION_LEASE_TARGETS` only configures the primary Hyperdrive bindings (`app`, `uts`,
   `app-readonly`, `app-dml`), so there is no separate replica role or sweeper to rotate.

---

## 4. Workload containment kill switch

Use this when a deployment is behaving maliciously or is actively exploited. Contain first,
investigate second. Both platforms keep the previous known-good version addressable, so this is
reversible.

### 4a. Cloudflare Worker: roll back the version

The supported path is the **Deploy a pinned Cloudflare Worker version** workflow: it takes an
existing version id, records the reason in Cloudflare, and verifies 100% traffic on that version.
Only the named incident operators may dispatch it.

```sh
gh workflow run worker-version-deploy.yml \
  -f worker="$WORKER" \
  -f version_id="$VERSION_ID" \
  -f reason="incident: $INCIDENT_ID containment"
```

Pick the version from the Worker's deployment history (the version that served before the
incident), not from a bare version list:

```sh
npx wrangler deployments list --name "$WORKER" --json \
  | jq -r '.[] | [.versions[0].version_id, .created_on, .annotations["workers/message"] // ""] | @tsv'
```

If no safe version exists, pause the route instead of leaving the bad code serving:

The Worker route and the custom domain are two different objects. Workers Routes are
**zone-scoped** (`/zones/$CF_ZONE_ID/workers/routes`); the production custom domains are account
objects (`/accounts/$CF_ACCOUNT_ID/workers/domains`). Handle whichever serves the bad code, and
keep the exact patterns in the incident record.

1. Record the routes in the Worker's zone:

   ```sh
   curl -fsS "https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/workers/routes" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN" | jq -r '.result[] | [.id, .pattern] | @tsv'
   ```

   For a custom domain, record the domain object instead:

   ```sh
   curl -fsS "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/domains" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN" \
     | jq -r '.result[] | [.id, .hostname, .service, .zone_id, .environment] | @tsv'
   ```

2. Delete the route (zone) or detach the custom domain:

   ```sh
   curl -fsS -X DELETE \
     "https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/workers/routes/$ROUTE_ID" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN"
   # or, for a custom domain:
   curl -fsS -X DELETE \
     "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/domains/$DOMAIN_ID" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN"
   ```

3. Restore after containment by re-creating the recorded object:

   ```sh
   curl -fsS -X POST \
     "https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/workers/routes" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN" \
     -H 'content-type: application/json' \
     -d "{\"pattern\":\"$ROUTE_PATTERN\",\"script\":\"$WORKER\"}"
   # custom domain: PUT (attach), with the recorded hostname, service, zone_id and environment
   curl -fsS -X PUT \
     "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/workers/domains" \
     -H "Authorization: Bearer $CF_OPERATOR_TOKEN" \
     -H 'content-type: application/json' \
     -d "{\"hostname\":\"$HOSTNAME\",\"service\":\"$WORKER\",\"zone_id\":\"$CF_ZONE_ID\",\"environment\":\"$CF_ENVIRONMENT\"}"
   ```

4. Verify with `curl -fsS -o /dev/null -w '%{http_code}\n' "https://$HOST/"` and the Worker's
   Axiom stream. A rolled-back Worker keeps its Durable Object state: do not assume the bad code
   did not write state; review the object's audit stream before restoring traffic.

### 4b. Vercel: abort the current production release

`rr abort` is the operator alias for the same rollback as `vercel rollback`: it promotes the last
known-good production deployment and leaves the bad one addressable for forensics. If the alias is
not on the incident machine, use the CLI directly.

```sh
# VERCEL_TOKEN is the operator's short-lived token; never a project deploy token.
vercel rollback "$PREVIOUS_DEPLOYMENT_URL" --yes --token "$VERCEL_TOKEN"
```

Or, without the CLI: Vercel dashboard → the project → `Deployments` → the last known-good
production deployment → `⋯` → `Promote to Production`.

Verify:

```sh
vercel inspect "$PREVIOUS_DEPLOYMENT_URL" --token "$VERCEL_TOKEN" | grep -E 'status|commit'

# One record must map the production alias to exactly this deployment.
ALIAS="app.kilo.ai"
DEPLOYMENT_URL=$(printf '%s' "$PREVIOUS_DEPLOYMENT_URL" | sed -E 's#^https?://##; s#/$##')
curl -fsS "https://api.vercel.com/v4/aliases?limit=100" \
  -H "Authorization: Bearer $VERCEL_TOKEN" \
  | jq -e --arg alias "$ALIAS" --arg url "$DEPLOYMENT_URL" \
      'any(.aliases[]?; .alias == $alias and .deployment.url == $url)' >/dev/null \
  && echo "OK: alias verified"
```

The `inspect` output must show `Ready` and the last known-good commit, and `jq -e` must exit 0
on the single alias record whose `deployment.url` equals `$prev_host`. A `Ready` deployment is not
proof that the alias moved: the alias target is the proof. Then remove the bad
deployment's environment-variable changes, and rotate any secret the bad deployment read. If the
bad deployment is still building, cancel it in the dashboard before promoting.

### 4c. After containment

1. Preserve evidence: Worker version id, deployment URL, build logs, and the Axiom window.
2. Rotate every secret the contained deployment could read (runbook 3).
3. Do not re-deploy the bad commit. Fix forward on a branch, verify locally/in CI, and ship through
   the normal gate.
4. Post the containment time, the version/deployment restored, and the evidence links in the
   incident record and `#kilo-admin-actions-feed`.
