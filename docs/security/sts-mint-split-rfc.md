# RFC: split Tier-0 minting into an `sts-mint` Worker

- **Status:** Proposed (IMP-16, threat-model decision Q9)
- **Decision owner:** platform security
- **Target:** after Step 10 (hostile red team), before the Phase 5 Tier-0 review
- **Supersedes:** nothing; this RFC evaluates the split, it does not authorise the migration by itself

## 1. Problem

`services/sts` is one Worker with two jobs of very different blast radius:

1. **Bundle serving and service-token verification** — `/v1/bundle`, `/v1/token`, the JWKS and
   snapshot routes, the manager webhook, `BundleDO`, `RefresherDO`, `SignerDO`, `DenialDO`,
   `TokenSignerDO`, `TokenKeySetDO`, `SecretCrudDO`. This path is read-mostly, serves every
   registered workload, and necessarily
   holds the refresher identity that reads the whole `/shared` (and per-workload `/workloads/…`)
   tree.
2. **Tier-0 minting** — five routes: `/v1/ci/cloudflare-deploy-token` and
   `/v1/ci/cloudflare-deploy-token/revoke`, `/v1/ci/github-app-token`, and
   `/v1/ci/db-migration-lease` and `/v1/ci/db-migration-lease/revoke`, served by
   `DeployTokenDO`, `GithubAppTokenDO` and `DbMigrationLeaseDO`. These objects hold the Cloudflare
   account minting token, the Kilo Maintainer App private key and the database lease issuer login,
   and the code runs in the same script, isolate and Durable Object namespace as (1).

The threat-model finding (`Q9`) is that a defect or code-execution primitive on the high-traffic
bundle path reaches the same Worker that can mint account-scoped Cloudflare tokens, GitHub
installation tokens and database logins. The two jobs do not need to share a process, a bundle or
an identity; they share only a repository and a deploy pipeline.

## 2. Options

### A. Keep one Worker (status quo)

No migration cost. The bundle path and the minting path keep one script, one deploy, one EU
Durable Object namespace and one manager identity. Any future bundle-path RCE, dependency
compromise or route-level authorization bug is a Tier-0 compromise.

### B. Split out `sts-mint` (recommended)

A second Worker, `sts-mint`, owns the five minting routes and the three minting Durable Objects.
`sts` keeps bundle serving, service-token verification, the public key routes and the refresher.
Each Worker gets its own manager identity signer and its own Infisical identity.

### C. Split only the credentials, not the code

Move the minting credentials behind another service (a `minting-broker` that `sts` calls). This
reduces what the bundle isolate can read only if the broker has a separate identity and the
`sts` isolate cannot call it with a manager identity. That is Option B with an extra hop and an
extra trust boundary, so it is not considered separately.

## 3. Recommended shape (Option B)

| Surface | `sts` (after) | `sts-mint` |
|---|---|---|
| Routes | `/v1/bundle`, `/v1/token`, `/.well-known/*`, `/manager-webhook` | the five `/v1/ci/*` minting routes (three credits, two revokes) |
| Durable Objects | `BundleDO`, `RefresherDO`, `SignerDO`, `TokenSignerDO`, `TokenKeySetDO`, `DenialDO`, `SecretCrudDO` | `DeployTokenDO`, `GithubAppTokenDO`, `DbMigrationLeaseDO`, plus the minting `SignerDO` that authenticates the manager login and a separate relay token signer/keyset (`TokenSignerDO`/`TokenKeySetDO` or equivalent) for the GitHub relay service token |
| Infisical identity | refresher `MANAGER_IDENTITY_ID` (`/shared`, `/workloads/…`, `/ci/**` with the `/ci/minting` deny) | `MINTING_MANAGER_IDENTITY_ID` (`/ci/minting` only), rebound from `sts`'s signer to `sts-mint`'s signer |
| Audit | existing streams and `kilo-audit` producer | its own stream names and the same `kilo-audit` producer |
| Hostname | `sts.kilo-sts.dev` | `sts-mint.kiloapps.io` |
| Cron | `*/5` refresher | none; minting is request-driven |

The minting routes authenticate the caller directly (GitHub OIDC `workflow_run` claims, the same
policy loader), so `sts-mint` does **not** trust a service token minted by `sts`. That is
deliberate: if `sts-mint` accepted `sts` tokens, a compromise of the bundle path could mint a
`sts` token for a CI grant and defeat the split.

Callers that must move: the CI workflows and `scripts/ci/sts-deploy-token.sh`, plus the Vercel
caller `apps/web/src/lib/github/sts-admin-stats-token.ts` (lines 671-697 mint a GitHub App
installation token for admin stats through `/v1/ci/github-app-token`). The Vercel caller presents
its own **Vercel OIDC identity token**, not a token minted by the bundle Worker. `sts-mint` must
verify that identity token directly against Vercel's OIDC issuer, with a `sts-mint`-specific
audience and the Web workload's scope grant; it must never accept an STS token signed by the
bundle Worker for this route, or the split would recreate the trust path it removes.

`GithubAppTokenDO` keeps its own GitHub relay authentication (`GITHUB_APP_RELAY_URL` and its
short-lived relay service token). Today `GithubAppTokenDO` mints that token through `TokenSignerDO`
with audience/scope `STS_GITHUB_APP_RELAY_STS_MINT`; `services/github-app-relay/src/main.ts`
verifies it against `STS_ISSUERS[environment]` and the `TokenKeySetDO`-backed
`/.well-known/jwks.json` — it does not use the Infisical manager `SignerDO`. Splitting this flow to
`sts-mint` therefore requires a separate relay token signer/keyset on `sts-mint` and updated trust
in `github-app-relay` (its issuer, audience, and JWKS source). The relay cutover is a separate
change: `github-app-relay` must trust the new `sts-mint` relay credential/issuer and its keyset,
and stop trusting the bundle Worker's signing key for minting, before the old minting routes are
removed. Until that verifier is live, keep the old relay path serving; do not dual-trust both
issuers longer than the drain window.

### 3.1 Blast-radius reduction

- A compromise of `sts` no longer yields the Cloudflare account minting token, the GitHub App
  private key or the database lease issuer login. It still yields every workload secret readable
  by the refresher — that is `sts`'s job and is unchanged.
- A compromise of `sts-mint` yields the Tier-0 minting capability but not the bag of every
  workload secret: `sts-mint` has no bundle binding and no refresher identity.
- The public bundle read path is the highest-traffic, most exposed surface. Removing the
  credential-bearing code from it removes the "read endpoint bug becomes account takeover" path.
- The two Workers can be reviewed and deployed independently: a change to minting policy no
  longer requires shipping the bundle path, and vice versa.

### 3.2 What does not change

- Infisical folder grants and the STS policy documents remain the source of truth; only the
  identity that reads them is split.
- Verifiers, token formats, `kid` sets and revocation mechanisms for end-user tokens are untouched.
  The end-user token signing keys stay in `sts`, and `sts-mint` does not sign end-user tokens;
  however, `github-app-relay`'s verifier trust (issuer, audience, and JWKS source) must be updated
  for `sts-mint`'s separate relay service-token signer/keyset used by `GithubAppTokenDO`'s
  `github-app-relay` calls, as described above.
- The audit relay and `kilo-audit` dataset are unchanged; `sts-mint` is one more producer with
  its own stream names. Minting audit rows go through `AUDIT_QUEUE` to R2 and Axiom, never through
  Web's `writeAdminActions`; verification is the Axiom `deploy_token.*`, `github_app_token.*` and
  `db_migration_lease.*` events beside their R2 archive objects.

## 4. Durable Object migration path

A Durable Object cannot move between Workers. The three minting objects hold only bounded,
transient or operational state, which makes a drain-and-cutover safe once that retained state is
accounted for:

| Object | State | Bound |
|---|---|---|
| `DeployTokenDO` | one row per mint in flight, its audit rows and stream; retained `deploy_token` rows (including owed deletions, unchecked windows, and `outcome_unknown` rows); `deploy_token_sweep` and `deploy_token_sweep_retry`; `deploy_token_credential_hold`; and `deploy_token_route` / `deploy_token_route_zone` baselines | Cloudflare token TTL is up to 3600 s (1 h), but rows are retained for 24 h (`DEPLOY_TOKEN_ROW_RETENTION_MS`); owed deletions, unchecked windows, `outcome_unknown` rows, sweep retries, credential holds and route baselines can outlive that window and must drain (or be proven unnecessary) before deletion |
| `GithubAppTokenDO` | the mint rows, its transient caches (the App JWT `#appJwt`, the installation-lookup record `#installation` with its 24 h TTL, mirrored in KV, and the short-lived relay service token `#relayToken`), and its stream; AES-GCM sealed outstanding tokens in `github_app_token.sealed_token` and legacy `github-token-revoke:` KV keys | Rows are retained for 1 h (`GITHUB_APP_TOKEN_ROW_RETENTION_MS`); GitHub installation token lifetime is 1 h; sealed tokens and legacy revoke keys block row pruning until the token expires or is confirmed revoked |
| `DbMigrationLeaseDO` | lease rows, revocation retries and the stream | lease TTL is clamped to 1800 s; the sweeper alarm handles revocations, and owed or `unconfirmed` rows can outlive 24 h |

Steps:

1. Create `sts-mint` with its own EU-jurisdiction DO classes and its own audit streams. It writes
   to the same `kilo-audit` queue.
2. **Dual-run.** Deploy `sts-mint` with all five routes live but no traffic: Cloudflare deploy
   token mint and revoke, GitHub App token, and database lease mint and revoke. Add a
   `STS_MINT_URL` variable to the CI workflows and prove each route on a canary workflow,
   including the two revoke calls (a mint with no working revoke leaves an account token behind).
   Exercise the Vercel Web caller (`sts-admin-stats-token.ts`) against `sts-mint`'s own OIDC
   audience. The old `sts` routes stay live and keep serving.
3. **Switch callers.** Change the base URL for all five routes in the CI workflows/actions, in
   `scripts/ci/sts-deploy-token.sh`, and for the Vercel Web caller. Refuse new issuance on the old
   `sts` **mint** routes with `410 Gone` (a policy flag) only after both mint and revoke are proven
   on `sts-mint`. Keep the legacy **revoke** routes open against the old Durable Objects until
   every in-flight old-generation credential and database lease has expired or been revoked: a
   token minted by the old object must still be revocable through its own object.
4. **Drain.** After the last request to the old routes, wait out the retained-state bounds above —
   for `DeployTokenDO` at least 24 h (`DEPLOY_TOKEN_ROW_RETENTION_MS`) plus the audit relay window,
   and only once owed deletions, unchecked windows, `outcome_unknown` rows, sweep retries and
   credential holds are cleared or explicitly resolved; for `GithubAppTokenDO` at least 1 h
   (`GITHUB_APP_TOKEN_ROW_RETENTION_MS`) plus the audit relay window, and only once no
   `github_app_token.sealed_token` record or legacy `github-token-revoke:` KV key remains for an
   unexpired or unrevoked token — before removing the classes. The old objects' streams relay their
   final rows; the audit queue is the record after that.
   **Irreversible boundary.** Steps 1-4 keep a URL-only rollback. Step 5 deletes the two
   short-drain classes and their routes; after it there is no URL-only rollback for those two
   objects. Recovery then means redeploying/recreating the classes and their Durable Objects and
   accepting a mint gap. Do Step 5 only after Step 4's drain is proven.

5. **Short-drain cleanup.** Delete only `DeployTokenDO` and `GithubAppTokenDO` from `sts`
   (`deleted_classes`) and remove their routes and minting credentials only after Step 4's drain
   bounds and retained-state proofs are satisfied. Keep `DbMigrationLeaseDO`,
   its routes, its policy grant and the old minting identity in place: an owed or `unconfirmed`
   lease can outlive the short drain, and its revoke path must keep working.
6. **Lease cleanup, separately.** Once an explicit database proof shows every issued role and
   session dropped and every owed/`unconfirmed` lease row closed, delete `DbMigrationLeaseDO` and
   its remaining credential grant in their own change. The other two classes were already deleted
   at the Step 5 boundary; the lease object is deliberately the last to go.

Cloudflare's `transferred_classes` migration **does** preserve the Durable Object's storage: the
object moves with its data to the receiving Worker, and the sending Worker must stop using the
class. So there is a genuine choice:

- **State-preserving transfer:** no mint drain, no double-mint risk, but the objects become
  writable by `sts-mint` only after a coordinated deploy and the old Worker keeps the storage until
  the transfer completes. A rollback after the transfer is another transfer back, not a URL
  switch.
- **Fresh classes plus drain (recommended):** re-create the objects in `sts-mint`, wait out the
  TTLs above, then delete the old classes. It is slower but reversible with a URL switch until
  deletion, and the old and new objects never share state.

The fresh-class path is chosen because these objects hold only bounded mint and operational state
and the audit stream; a transfer would save the drain but make rollback harder.

The fresh-class migration does not copy DO storage (whereas a `transferred_classes` move would).
That is safe only because every piece of retained state is drained before deletion: for
`DeployTokenDO`, in-flight mints and retained rows (including owed deletions, unchecked windows,
`outcome_unknown` rows), sweep/retry state, credential hold, and route baselines are cleared or
resolved; for `GithubAppTokenDO`, rows are drained and no sealed token or legacy revoke key remains
unexpired or unrevoked; and all audit rows are already relayed. Deleting an object with unresolved
owed deletions, `outcome_unknown` rows, or unrevoked sealed tokens would strand them. A future
object that keeps long-lived state must use the transfer path or its own drain, not this procedure.

`DbMigrationLeaseDO` is excluded from the short-drain deletion. Its lease rows and revocation
retries can stay owed for up to 24 hours, and rows whose outcome is `unconfirmed` can outlive that
window. Keep the old `DbMigrationLeaseDO` and its `sts:<environment>:db-migration-leases` stream
alive until an explicit database proof shows every issued role and session is dropped: query the
lease records, the `unconfirmed` rows, and the database's `pg_roles`/`pg_stat_activity` for the
issuer's roles, and require zero live roles, zero live sessions and zero owed rows. Do not delete
it on the same schedule as the deploy-token and GitHub-app classes.

## 5. Infisical and policy isolation

- `sts-mint` is a new STS policy workload with `identity.kind: worker-binding` and exactly the
  minting secrets: `CLOUDFLARE_MINTING_TOKEN`, `KILOCODE_MAINTAINER_APP_PRIVATE_KEY` and the DB
  lease issuer credentials. It reads the `/ci/minting` folder only.
- `sts` keeps the refresher grants and loses every minting grant. Its `MINTING_MANAGER_IDENTITY_ID`
  variable is removed with the old routes.
- Both Workers have their own `SecretsBroker` entrypoint and their own manager signer. The
  manager login is a worker-binding proof: `sts` can authenticate only the refresher identity;
  `sts-mint` can authenticate only the minting identity. Neither can name the other's identity id.
- The existing deny on `/ci/minting/**` for the refresher identity stays in force. The split makes
  it structural rather than solely RBAC-enforced.

## 6. Trade-offs

| Concern | Assessment |
|---|---|
| Extra Worker and DO namespace | Small fixed cost: one worker, one custom domain, one EU DO namespace, one extra deploy job. |
| Two copies of the policy loader and OIDC verifier | Avoid duplication by extracting the shared code into a `@kilocode/sts-core` package (or importing `services/sts/src` through the workspace); the two Workers must not drift on claim checks. This is the main engineering cost. |
| Two manager signers / key sets | Two DO instances and two manager login keys; no change to end-user token keys. Key-set hosting and revocation runbooks are unchanged for those keys. |
| Caller migration | Four route URLs in CI and one script. A failed switch is `410`, visible, and reversible. |
| Latency | No added hop: callers use `sts-mint.kiloapps.io` directly. A proxy through `sts` would preserve the old blast radius and is rejected. |
| Observability | New stream names and one more deploy target; Axiom monitors must list both Workers. |
| Rollback | Before the old classes are deleted, rollback is a URL switch plus redeploy. After deletion, rollback requires re-creating the old objects; treat that point as the point of no return. |
| Residual risk | `sts-mint` compromise still mints account-scoped tokens; the split narrows *who can reach the minting capability*, it does not make the capability harmless. |

## 7. Decision and sign-off gates

Recommendation: **proceed with Option B after Step 10**, gated on all of:

1. The shared policy/OIDC code lives in one package (no forked claim checks between the Workers).
2. The `410` drain is proven in staging: an un-migrated caller fails closed and pages.
3. The audit streams of both Workers appear in Axiom (`kilo-audit`) and their batches in R2 during
   the dual-run; the verification reads `AUDIT_QUEUE` delivery evidence, not Web's
   `writeAdminActions`.
4. The threat-model owner signs off that a compromise of the bundle path no longer reaches a
   Tier-0 credential.

Open questions for Step 10 to answer:

- Does the red team reach the minting routes through the bundle path today? If yes, the split is
  a P1, not a P2.
- Does any caller hold a long-lived minting URL rather than reading it from configuration? A
  hard-coded URL lengthens the drain.
- Can `sts-mint` share the `sts` custom-domain zone safely, or does a separate zone reduce the
  certificate/DNS blast radius?
