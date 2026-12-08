# RFC: split Tier-0 minting into an `sts-mint` Worker

- **Status:** Proposed (IMP-16, threat-model decision Q9)
- **Decision owner:** platform security
- **Target:** after Step 10 (hostile red team), before the Phase 5 Tier-0 review
- **Supersedes:** nothing; this RFC evaluates the split, it does not authorise the migration by itself

## 1. Problem

`services/sts` is one Worker with two jobs of very different blast radius:

1. **Bundle serving and service-token verification** — `/v1/bundle`, `/v1/token`, the JWKS and
   snapshot routes, the manager webhook, `BundleDO`, `RefresherDO`, `SignerDO`, `TokenSignerDO`,
   `TokenKeySetDO`. This path is read-mostly, serves every registered workload, and necessarily
   holds the refresher identity that reads the whole `/shared` (and per-workload `/workloads/…`)
   tree.
2. **Tier-0 minting** — `/v1/ci/cloudflare-deploy-token` (+revoke),
   `/v1/ci/github-app-token`, `/v1/ci/db-migration-lease` (+revoke), served by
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

A second Worker, `sts-mint`, owns the four minting routes and the three minting Durable Objects.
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
| Routes | `/v1/bundle`, `/v1/token`, `/.well-known/*`, `/manager-webhook` | the four `/v1/ci/*` minting routes |
| Durable Objects | `BundleDO`, `RefresherDO`, `SignerDO`, `TokenSignerDO`, `TokenKeySetDO`, `DenialDO` | `DeployTokenDO`, `GithubAppTokenDO`, `DbMigrationLeaseDO`, plus the minting `SignerDO` that authenticates the manager login |
| Infisical identity | refresher `MANAGER_IDENTITY_ID` (`/shared`, `/workloads/…`, `/ci/**` with the `/ci/minting` deny) | `MINTING_MANAGER_IDENTITY_ID` (`/ci/minting` only; the existing identity, unchanged) |
| Audit | existing streams and `kilo-audit` producer | its own stream names and the same `kilo-audit` producer |
| Hostname | `sts.kiloapps.io` | `sts-mint.kiloapps.io` |
| Cron | `*/5` refresher | none; minting is request-driven |

The minting routes authenticate the caller directly (GitHub OIDC `workflow_run` claims, the same
policy loader), so `sts-mint` does **not** trust a service token minted by `sts`. That is
deliberate: if `sts-mint` accepted `sts` tokens, a compromise of the bundle path could mint a
`sts` token for a CI grant and defeat the split.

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
- Verifiers, token formats, `kid` sets and revocation mechanisms are untouched. The signing keys
  stay in `sts`; `sts-mint` does not sign end-user tokens.
- The audit relay and `kilo-audit` dataset are unchanged; `sts-mint` is one more producer with
  its own stream names.

## 4. Durable Object migration path

A Durable Object cannot move between Workers. The three minting objects hold only bounded,
transient state, which makes a drain-and-cutover safe:

| Object | State | Bound |
|---|---|---|
| `DeployTokenDO` | one row per mint in flight, its audit rows and stream | 600 s Cloudflare token TTL; the object's 30 s budget and alarm close a stopped creation as `unknown` |
| `GithubAppTokenDO` | the hour's mint rows, the cached installation token and its stream | GitHub installation token lifetime is 1 h |
| `DbMigrationLeaseDO` | lease rows, revocation retries and the stream | lease TTL is clamped to 1800 s; the sweeper alarm handles revocations |

Steps:

1. Create `sts-mint` with its own EU-jurisdiction DO classes and its own audit streams. It writes
   to the same `kilo-audit` queue.
2. **Dual-run.** Deploy `sts-mint` with the minting routes live but no traffic. Add a
   `STS_MINT_URL` variable to the CI workflows and deploy the four routes to a canary workflow
   first. The old `sts` routes stay live and keep serving.
3. **Switch callers.** Change the base URL for the four routes in the CI workflows/actions and in
   `scripts/ci/sts-deploy-token.sh`. A caller that still points at `sts` is refused with `410 Gone`
   (a policy flag), not silently redirected, so an un-migrated caller fails closed and pages.
4. **Drain.** After the last request to the old routes, wait one token TTL plus the audit relay
   window (at least 1 h) before removing the classes. The old objects' streams relay their final
   rows; the audit queue is the record after that.
5. **Delete the old classes** from `sts` (`deleted_classes` in the migration tag) and remove
   `DeployTokenDO`/`GithubAppTokenDO`/`DbMigrationLeaseDO` and the minting identity from the `sts`
   policy/worker vars. Until this point, a rollback is a URL switch back.
6. **Remove the old routes** from `sts` in the same change that deletes the classes, so no caller
   can hit a half-removed route.

The migration does not copy DO storage. That is safe only because every object's durable state is
either an in-flight mint (bounded by the TTL above) or an audit row already relayed. A future
object that keeps long-lived state must not move under this procedure.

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
3. The audit streams of both Workers appear in `kilo-audit` and the admin-actions feed during the
   dual-run.
4. The threat-model owner signs off that a compromise of the bundle path no longer reaches a
   Tier-0 credential.

Open questions for Step 10 to answer:

- Does the red team reach the minting routes through the bundle path today? If yes, the split is
  a P1, not a P2.
- Does any caller hold a long-lived minting URL rather than reading it from configuration? A
  hard-coded URL lengthens the drain.
- Can `sts-mint` share the `sts` custom-domain zone safely, or does a separate zone reduce the
  certificate/DNS blast radius?
