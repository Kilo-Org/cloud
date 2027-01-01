# Factory Workflow Rollout

The Cloud integration is for local qualification only. Keep hosted enrollment and dispatch disabled. The linked [Factory enrollment](https://github.com/Kilo-Org/factory/issues/177) and [executor](https://github.com/Kilo-Org/factory/issues/178) changes are separate. Factory's local Docker path does not use Kilo Web, STS, UTS, or Sandbox v1.

## Local Factory sign-in and inventory

Use an isolated development checkout, fresh synthetic data and the matching `kilo-dev` Factory client. No personal GitHub token, GitHub OAuth app, production account, Pages secret or Cloud Agent identity is required. Never enable shell tracing. Use a private shell or secret manager to supply matching values to the servers, never to Designer. Generate these **once** per run:

```sh
export FACTORY_IDENTITY_DEV_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
export FACTORY_WORKFLOW_DEV_HANDOFF_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")
export FACTORY_CLOUD_PORT=8788
export KILO_DEV_ORIGIN=http://localhost:3000
export FACTORY_WORKFLOW_DEV_DEPLOYMENT=local-factory
export FACTORY_WORKFLOW_DEV_ORGANIZATION_ID=11111111-1111-4111-8111-111111111111
export FACTORY_IDENTITY_DEV_ORGANIZATION_IDS=$FACTORY_WORKFLOW_DEV_ORGANIZATION_ID
export FACTORY_GITHUB_DEV_ORIGIN=http://127.0.0.1:4790
export EMAIL_SIGNUPS_ENABLED=true
```

1. Follow [local setup](../DEVELOPMENT.md) with a disposable PostgreSQL and Redis. Run `pnpm dev:mock-github` in a separate terminal. Run `KILO_PORT_OFFSET=auto pnpm dev:env nextjs`, `pnpm test:db`, then set `KILO_DEV_ORIGIN` to the generated Web origin (including offset). Put the above settings in the worktree's ignored, mode-0600 `.env.development.local` **after** environment generation, without the `export` keyword, using the actual generated values, not shell expressions. Keep them out of tmux arguments. Use a fresh tmux server or ensure it has no conflicting environment. Run `KILO_PORT_OFFSET=auto pnpm dev:start nextjs`. Check `pnpm dev:status --json` for Web, Git Token Service and the [local identity stack](../DEVELOPMENT.md#local-identity-stack). The launcher pins Web and Git Token Service to loopback, rejects a conflicting Web origin, disables Web dev request traces for this session and writes only identity settings to Git Token Service's private dev vars. Use a trusted machine and dedicated browser profile: localhost cookies span ports, so Factory and UTS must be trusted local processes. Factory does not forward browser cookies to either adapter. Never use a tunnel or untrusted localhost service. Remove the added entries after testing.
2. Prefer offset zero (Web 3000, Git Token Service 8802). With offset 400 use 3400 and 9202, respectively. The local identity stack (STS, UTS, revocation feed and synthetic manager) also adds the resolved offset to its base ports; read the current STS and UTS ports from `pnpm dev:status --json` and use each port on `localhost` for its origin. For email sign-in the UTS Web resolver expects the loopback Web origin on port 3000 to reach this same Web instance; use zero offset or an isolated loopback forward from free port 3000 to the offset Web. Never use another worktree's resolver. Factory has its own port: the **only** callback uses the `http` scheme, the exact hostname `localhost`, port `8788`, and path `/auth/callback`, with no query or fragment. Do not substitute an IP address for the hostname. If using another port, use the matching `FACTORY_CLOUD_PORT` on all three servers. Restart after changing settings.
3. Sign in once at Web `/users/sign_in?uts=1` with a fresh synthetic email such as `factory-16084@example.test`. Use the local UTS development mailbox described in the identity guide to finish enrollment. Complete onboarding first. Obtain the verified subject from the new account's profile. In **this worktree's disposable database only**, set the psql variable `subject` to that ID and run:

```sql
BEGIN;
INSERT INTO organizations (id, name) VALUES ('11111111-1111-4111-8111-111111111111', 'Dev Alpha');
INSERT INTO organization_memberships (kilo_user_id, organization_id, role)
VALUES (:'subject', '11111111-1111-4111-8111-111111111111', 'member');
WITH app AS (
  INSERT INTO github_app_installations
    (github_app_type, installation_id, account_login, account_type, lifecycle_state, repository_access, repositories)
  VALUES ('standard','1001','example-alpha','Organization','active','selected',
    '[{"id":101,"name":"first","full_name":"example-alpha/first","private":true}]') RETURNING id
)
INSERT INTO platform_integrations (owned_by_organization_id, platform, integration_type, integration_status,
  github_connection_role, github_app_type, platform_installation_id, github_installation_id)
SELECT '11111111-1111-4111-8111-111111111111','github','app','active','workflow','standard','1001',id FROM app;
COMMIT;
```

4. From Factory, install its pinned dependencies and run `FACTORY_CLOUD_IDENTITY=kilo-dev KILO_DEV_ORIGIN=http://localhost:3000 GIT_TOKEN_DEV_ORIGIN=http://localhost:8802 make start-cloud` with the same port, identity secret and workflow settings. The launcher probes Web `GET /api/kfactory-auth/ready` and Git Token Service `GET /factory/repositories/ready` with `Authorization: Bearer <FACTORY_IDENTITY_DEV_SECRET>`. Expect HTTP 200 and `{"contract":"factory-identity-v1","environment":"development"}` and `{"contract":"factory-repositories-v1","environment":"development"}` respectively. No fallback to fixture mode. Web exchanges a 60-second single-use S256 code. Server POSTs use the same bearer; Web access requires `loginId` and `kiloUserId`, inventory requires `X-Factory-Login-Id` and the exact verified subject, organization and integration. Never log login proofs or callback queries.
5. Run `make stop-cloud` after the first migration. Use Factory's local D1 instructions, **not** the fixture database. Put the following in a private temporary SQL file, replacing `<subject>` with the exact verified ID. Run `node_modules/.bin/wrangler d1 execute DB --local --config deployment/cloud/wrangler.jsonc --persist-to .factory-cloud.local/kilo-dev --env-file /dev/null --file /path/to/private-seed.sql`. Sign-in never creates a workspace or grants ownership.

```sql
INSERT INTO hosted_workspaces (id, organization_id, name)
VALUES ('33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111','Dev Alpha');
INSERT INTO hosted_memberships (workspace, kilo_user_id, role)
VALUES ('33333333-3333-4333-8333-333333333333','<subject>','owner');
```

6. Repeat the start command, sign in with Kilo, select Dev Alpha and open Repositories. Only `example-alpha/first` should appear, never the unselected repo or installation 2002 (`example-beta/second`). For a second tenant repeat the Cloud seed with a distinct organization UUID, user, `2002`, `example-beta`, `202` and `second`; register both comma-separated UUIDs on Web. Remove the first user's Alpha membership in the disposable database and reload: access disappears. Sign out. This does not grant execution or spending authority. In this setup approved status additionally returns the verified `integrationId` after checking the live mock installation, including after sign-out. Never substitute an inventory login for workflow consent.
7. Stop with `make stop-cloud`, `pnpm dev:stop` and stop the mock and any loopback forward. Remove the private seed and generated `.wrangler/dev-auth/git-token-service.dev.vars`, discard only the disposable test data, close the private shell and clear local browser state. Do not migrate or delete an existing user's Docker or fixture data.

## Local Consent Handoff

Start the [local identity stack](../DEVELOPMENT.md#local-identity-stack) and run Web on loopback with local Redis for approval state. Use a synthetic organization in the Sandbox allowlists and the local Factory workflow policy in UTS. Set `FACTORY_WORKFLOW_DEV_DEPLOYMENT`, `FACTORY_WORKFLOW_DEV_ORGANIZATION_ID`, and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` on Web. Use a dedicated secret of 32 random bytes encoded as unpadded base64url. Share it with the local Factory **server** only, never with Designer or the browser. Do not use these settings to enable a Vercel deployment.

Factory must persist an immutable pending activation before it calls `POST /api/internal/kfactory/workflow-approval` with the handoff bearer and the following body. Use its verified Kilo subject, a positive pinned workflow revision, UUIDs for organization and all three Factory IDs, and a lowercase `owner/repo` approved for that organization. Do not send a generic target or scopes.

```json
{
  "action": "begin",
  "deployment": "local-factory",
  "userId": "<verified Kilo user ID>",
  "organizationId": "<organization UUID>",
  "workflowRevision": 1,
  "factory": {
    "workspaceId": "<workspace UUID>",
    "workflowId": "<workflow UUID>",
    "activationVersion": "<activation UUID>",
    "repository": "example-org/example-repo"
  }
}
```

Open the returned five-minute `approvalUrl` in the browser. Signing in does not grant execution authority. Only the initiating user can confirm the named activation and payer with a live Kilo session. Use the same server request with `action: "status"` to fetch the grant reference and binding. Only `status: "approved"` returns `grantId`, `organizationId`, `factory`, and `workflowRevision`, with `integrationId` when live inventory confirmed the pin. Use this receipt to enroll only the exact activation if it is still current. It does not authorize dispatch. After a lost response, retry or read status with the identical binding rather than starting another approval. A denied, expired, changed, or replaced request must not enable dispatch.

If `status` calls UTS to recover a grant, a bare UTS `404` or a recovery outage returns `503` with `error: "approval_unavailable"`, whether the approval is `issuing` or `approved`. For an `approved` record, `200` with `status: "inactive"` requires an explicit inactive response from UTS. Retry `status` with the same binding and bounded backoff; do not retire consent solely on a `503`. If the error persists, check that Web points to the development UTS instance and that the local Factory workflow policy is enabled there.

The five-minute window limits browser consent. Redis records are retained for a bounded window anchored to that immutable consent expiry (24 hours after `expiresAt`) and are then removed automatically. Every initial write and conditional transition sets the same fixed deadline, so retries, phase changes, and revocation never extend it. Within the retention window, the development-only records remember used activations (including denied or expired requests that have no UTS grant) and let Web reconcile or withdraw consent after sign-out. Once a record expires, a repeated `begin` could open a fresh consent window; before hosted rollout, define durable activation tombstones and a retention policy that preserves revocation and still rejects old activation IDs.

On disable, delete, supersession, or owner or repository change, fence dispatch first and send the same request with `action: "revoke"`. Use the original Web origin and deployment identity: they let Web find or cancel the same grant even if Redis loses the approval. Retry until revoked; `202` with `status: "revoking"` is not proof of revocation. If the Factory-side activation commit fails, use the same revoke path for the orphan. The initiating user can also withdraw consent from the approval page. Do not store the grant reference in the browser or enable an obsolete activation if a late approval arrives.

### Browser regression test

Use the disposable Web, UTS, PostgreSQL and Redis setup above, including the synthetic `example-alpha/first` repository and organization membership. Block non-loopback network egress for the fixture stack and Chrome, including during sign-in and test execution. The separate Factory worker and D1 setup are not needed: the test sends Factory's authenticated `begin` and `status` requests directly to local Web. Nothing dispatches a workflow. With `FACTORY_IDENTITY_DEV_SECRET` unset, the test can use the seeded repository inventory without a GitHub service.

Use a fresh Chrome profile to sign in with the synthetic account via UTS, not fake login. The Chrome test and the recorder command below send non-loopback traffic to an unused local proxy port; keep port 1 unused. Exit the recorder after sign-in. Use the actual local Web port. Keep the storage state private and outside Git; it contains session cookies.

```sh
pnpm --filter web exec playwright codegen --channel=chrome \
  --proxy-server=http://127.0.0.1:1 --proxy-bypass=localhost,127.0.0.1 \
  --save-storage=/private/path/kfactory-auth.json 'http://localhost:3000/users/sign_in?uts=1'
```

In a private environment file set the same `FACTORY_WORKFLOW_DEV_DEPLOYMENT`, `FACTORY_WORKFLOW_DEV_ORGANIZATION_ID`, and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` as Web. Also set `FACTORY_WORKFLOW_E2E_USER_ID` to the seeded account's Kilo subject, `FACTORY_WORKFLOW_E2E_STORAGE_STATE` to the saved storage state path, and `FACTORY_WORKFLOW_E2E_BASE_URL` to the local Web origin if it is not `http://localhost:3000`. Then run:

```sh
pnpm --filter web exec node --env-file=/private/path/factory-test.env node_modules/@playwright/test/cli.js test --config=playwright.kfactory-approval.config.ts
```

The test uses a fresh activation each run. It checks the native approval and withdrawal POSTs and the cookie-free handoff status of that same activation. It also follows a browser link from the approval page to a separate loopback origin and checks that the receiver sees no `Referer`. Share only inspected, sanitized evidence, not raw Playwright diagnostics or browser state. Dispose of the fixture data, private settings and browser state after testing.

## Sessionless Dispatch Verification

This contract is for `kilo-dev` only. Use `POST /api/internal/kfactory/workflow-approval` at the original, trusted loopback Web origin. Authenticate with the same dedicated deployment handoff bearer; never forward `Cookie` or `Origin` or substitute the Factory inventory credential. Use the same fields as `begin`, with `action: "verify"` and the exact `grantId` and `integrationId` UUIDs from the enrolled pin. Do not send scopes, tokens, a generic target, or browser-supplied fields.

| Result | Factory handling |
|---|---|
| `200` with `status: "verified"` plus `deployment`, `userId`, `organizationId`, `workflowRevision`, `factory`, `grantId`, and `integrationId` | Accept only an exact match with the current server-side pin. Recheck the activation and attempt fence after the call and before any effect. This is a point-in-time answer, not a credential or a lease. |
| `403` with `error: "dispatch_denied"` | Do not dispatch. If the exact enrolled pin was refused, fence it and reconcile or retire it before allowing dispatch again. Require fresh approval for invalidated consent. Do not reuse the result of another verification. |
| `503` with `error: "dispatch_unavailable"` | Do not dispatch or retire consent solely on this evidence. Retry the same fenced operation with bounded backoff. Treat transport failure and matching issuance still in progress within the consent window as unavailable. |
| `400`, `401`, `403` with `error: "forbidden"`, `404`, `413`, or an unexpected/malformed response | Do not dispatch. Treat request, credential, configuration, and protocol errors separately from confirmed consent refusal. `403 forbidden` means the requested deployment or organization does not match Web configuration. |

Web checks the existing approval and grant ID, then calls UTS's existing Web-only recovery endpoint to confirm the grant is still active, including UTS's live membership and applicable SSO checks. UTS marks a definitive inactive grant with `X-Kilo-Factory-Grant-Inactive: true` on its existing `404`; a bare `404` is unavailable for both `status` and `verify`. Run matching Cloud Web and UTS revisions locally. After UTS answers, Web checks current Kilo organization eligibility and the pinned organization App integration, installation, repository and SSO policy, then confirms the approval record is unchanged. These reads span services; they are not an atomic snapshot or a guarantee about subsequent changes. UTS independently rechecks the grant on token mint. No browser session, delegated user token, PAT, or personal GitHub fallback is used. The five-minute deadline expires an unapproved consent attempt, not an issued workflow grant. UTS enforces the lifetime of the short-lived Sandbox tokens it mints.

At consent, Web records the effective SSO requirement, source, WorkOS organization, and domains, not a browser credential. For a matching pin, Web checks for SSO drift even if issuance is incomplete, live inventory is not yet confirmed, or grant or repository verification fails. Detected drift fences the activation and attempts to revoke the exact UTS grant. Once fenced, policy rollback cannot reopen the activation. If revocation cannot be confirmed, keep the activation fenced and retry `status` or `revoke` until it reports `revoked`. A failed SSO check does not turn a confirmed refusal into an outage. Verification requires both a consent-time SSO pin and live inventory confirmation. `status` can confirm a cached repository pin against live inventory for the same integration, installation, and repository. The verifier does not record policy changes it could not observe. Factory must use a new activation and consent after retirement, even if the same repository and owner become eligible again.

[Factory #183](https://github.com/Kilo-Org/factory/issues/183) consumes this result for the exact current pin; [#184](https://github.com/Kilo-Org/factory/issues/184) owns the atomic activation and attempt fence. Web can refuse invalid Cloud consent but cannot inspect Factory's current or superseded controller state. Do not enable hosted admission or use the Cloud Agent-only UTS verifier from Factory.

The synthetic Cloud fixture is `apps/web/src/lib/kfactory-workflows/approval.test.ts`: a disposable `Synthetic KFactory Team`, its `acme/example` repository in organization installation `12345`, a generated activation and grant UUID, and a mock Web-to-UTS response. The fixture approves through the browser handler, then verifies with no browser state. Use the table above for Factory contract fixtures: exact success, mismatched echo, definite refusal (including revoked grant or changed SSO), and retryable failure after an earlier success. No live repository, IdP, model, or deployment is needed.

## Sandbox Qualification

**Keep real Factory agent dispatch disabled, including in `kilo-dev`.** Sandbox v1 has a shared isolated repository configuration, described in [Isolated Repository Sandboxes](#isolated-repository-sandboxes). An ordinary Factory create does not select it. This contract does not change hosted policy or authorize a live qualification run for [Factory #183](https://github.com/Kilo-Org/factory/issues/183).

Production rejects Factory grant verification. In development, the synthetic-only restriction is an operator requirement, not an HTTP enforcement boundary: a development profile with permissive entitlement allowlists can admit an otherwise valid workflow grant.

| Capability | Supported subset and limits |
|---|---|
| Repository admission | Factory's grant permits exactly one approved GitHub `owner/repo`. Sandbox create refuses other repositories, GitLab, `environmentId`, and `profileId`. The Worker preflights through the organization-owned GitHub App installation, with `accessPurpose: "workflow"` and `allowUserAuthorization: false`. No personal GitHub or PAT fallback. The preflight token stays in the Worker. The create request selects a branch or resolves the default branch, not an exact commit SHA. |
| Runtime GitHub authority | With the shared policy, the runtime receives an allocation-bound workspace alias for one GitHub App installation and repository ID. The broker requests read-only contents access. It forwards only Git fetch, not Git push, REST, GraphQL, LFS, or redirects. Without the policy, a repository-scoped alias can still authorize writes the installation permits. |
| Network isolation | With the shared policy, managed compute disables direct Internet access. Trusted egress allows only necessary platform traffic and Git fetch of the pinned repository. Requests to other repositories are denied even without an alias. An ordinary repository-scoped credential does not prohibit anonymous reads of public repositories. |
| Runtime freshness | With the shared policy, each physical allocation starts from the managed image without retained runtime state, including on replacement. A new sandbox gets a new workspace and allocation identity. An ordinary Sandbox v1 workspace is durable and may restore its disk on wake or replacement. Chats in one sandbox are not independent runtime boundaries. |
| One agent step | The workflow token is restricted to the [Factory route subset](../services/cloud-agent-next/src/v1/scopes.ts): no direct exec, files, terminals, previews, or configuration. One canonical chat per sandbox is enforced, but follow-up turns are allowed. The Factory controller, not the Sandbox route allowlist, must constrain the first milestone to one authorized step. |

The development HTTP subset uses `ENVIRONMENT=development` on Cloud Agent Next and the local UTS Factory policy. Enable only the synthetic organization through `SANDBOX_V1_ENABLED_IDS` on UTS and Cloud Agent Next; `SANDBOX_V1_MANAGED_COMPUTE_IDS` on Cloud Agent Next can enable managed compute for that organization. These allowlists are not runtime access controls. The `v1-auth`, `v1-admission.postgres`, and `sandbox-v1-workspace` suites exercise the HTTP, ledger, and allocation boundaries with synthetic UTS, Git token, balance, and provider adapters. `FACTORY_GITHUB_DEV_ORIGIN` is for inventory, not runtime GitHub egress. Do not substitute credentials, Docker, a no-write prompt, or a different provider.

### Authenticated development connection

Use a dedicated loopback HTTPS listener for the intended Cloud Agent Next Sandbox v1 Worker and the opt-in `@kilocode/sandbox/development` client in the separate Node.js controller. This is for `kilo-dev` only. The TLS identity is `cloud-agent-next-sandbox-v1.development.kilo.invalid` (Sandbox v1, audience `cloud-agent-next`, environment `development`). The name is used for TLS verification, not DNS. Do not configure this in a browser, Worker isolate, hosted deployment, or untrusted process. The default SDK and Worker settings are unchanged.

On the Cloud host, create a fresh private key and certificate for this development stack, outside the checkout. Run from the Cloud checkout after setting up the development dependencies. Build a dry-run Worker bundle, then start it with a direct workerd TLS listener on a free port. Do not use `wrangler dev --local-protocol https` for this bearer: it terminates TLS in its outer development proxy and forwards to the Worker over a separate HTTP hop.

```sh
umask 077
tls_dir=$(mktemp -d "${TMPDIR:-/tmp}/sandbox-v1.XXXXXXXX")
sandbox_port=8797
name=cloud-agent-next-sandbox-v1.development.kilo.invalid
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 \
  -subj "/CN=$name" -addext "subjectAltName=DNS:$name" \
  -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
  -keyout "$tls_dir/key.pem" -out "$tls_dir/cert.pem"
pnpm --filter cloud-agent-next exec wrangler deploy --dry-run --env dev \
  --containers-rollout none --outdir "$tls_dir/worker"
pnpm --filter cloud-agent-next run dev:sandbox-tls \
  "$tls_dir/worker" "$tls_dir/cert.pem" "$tls_dir/key.pem" "$sandbox_port"
```

The listener uses the Worker's existing `dev` bindings, local development variables, and the worktree's development service registry. If you use a different private registry, set the same `WRANGLER_REGISTRY_PATH` or `CLOUDFLARE_DEV_REGISTRY_PATH` for the listener and the dependency Workers. Rebuild the bundle and restart to pick up code changes.

**This launcher verifies transport only.** It disables container bindings, so a valid workflow bearer for an enabled organization and matching repository still receives `503 repository_policy_unavailable` from real isolated-repository preflight. The default HTTP `WORKER_URL` also does not meet the provider's requirement for a portless HTTPS origin. The loopback listener URL is for the controller only; setting it as `WORKER_URL` would not help. Do not proceed to create, drop the isolation policy, or switch destinations after this refusal. Real dispatch needs a separately qualified development Sandbox deployment with the controls in [Isolated repository sandboxes](#isolated-repository-sandboxes).

Provision only the public `cert.pem` and the port to the controller through trusted local configuration. Never fetch the pin from the listener, reuse the pair for another service or environment, share the key with the controller, or add this certificate to a global trust store. For rotation, stop the listener and controller, provision a fresh pair and pin, and restart both. Remove the old private key. A controller with a stale pin fails closed.

In the controller's Node.js transport, instantiate the development client with the pinned certificate and the workflow bearer from the [local STS/UTS handoff](#local-factory-sts-handoff). Build the SDK from this revision when consuming a local checkout (`pnpm --filter @kilocode/sandbox build`). `sandboxPort`, `certificatePath`, and `organizationId` below are trusted configuration; `resolveCurrentWorkflowToken` returns the in-memory `cloud-agent-next:sandboxes.v1.use` token for the exact currently verified activation.

```ts
import { readFile } from 'node:fs/promises';
import { createDevelopmentSandboxClient } from '@kilocode/sandbox/development';

const sandbox = createDevelopmentSandboxClient({
  port: sandboxPort,
  certificate: await readFile(certificatePath, 'utf8'),
  organizationId,
  token: resolveCurrentWorkflowToken,
});
```

Use this client for transport checks and synthetic preflight or dispatch. It verifies the exact leaf and development service name before sending HTTP headers on each connection to `127.0.0.1`. Missing or malformed configuration prevents use; an untrusted certificate or unreachable listener is a transport failure, and a redirect is refused even if it points back to a trusted service. Never fall back to HTTP, a new destination, the default SDK, or another credential. The transport supports HTTP Sandbox v1 methods, not terminal WebSockets. A successful preflight does not authenticate any subsequent connection.

Do not expose this probe to browsers, monitoring callers, or any caller that cannot allocate. This path does not issue a probe-only credential: the existing workflow `use` bearer still admits selected mutations and stays in the authorized controller. TLS authenticates the service to the controller; Sandbox v1 still authenticates and authorizes the caller through UTS on the existing Factory route subset.

The TLS handshake itself contacts only the configured loopback listener. Real repository preflight is a distinct operation: Sandbox checks the UTS grant and organization, checks managed-provider controls and placement, and uses Git Token Service to resolve and prove read-only authority through the organization-owned GitHub App. These checks can contact identity, provider and repository systems even though preflight does not reserve a workspace, allocate compute, or create a chat. Do not use it as offline liveness.

Cloud Web's [sessionless verifier](#sessionless-dispatch-verification) checks live inventory continuity against the original enrollment's integration, installation and repository IDs. The Factory controller must verify the exact current activation and returned integration before minting or dispatching and recheck its attempt fence. Sandbox independently checks the grant's organization and repository name, re-resolves current GitHub App authority at create, then pins the integration and repository IDs for that workspace. A name match in preflight is not continuity proof for the enrollment, and these separate checks are not atomic.

Credential-free verification runs `pnpm --filter @kilocode/sandbox test` and `pnpm --filter cloud-agent-next test scripts/dev-sandbox-tls.test.ts test/unit/v1-auth.test.ts`. The SDK and launcher tests send a synthetic bearer across loopback TLS. The launcher smoke uses a Worker fixture; the route tests use a signed fixture grant to verify the real route's refusal when provider controls are unavailable. No check enables hosted admission, performs live allocations or chats, or qualifies a managed provider.

### Isolated repository sandboxes

This Sandbox v1 configuration is available only to an organization explicitly listed in `SANDBOX_V1_ENABLED_IDS` on an eligible development deployment. A wildcard or user-ID entry alone does not enable it. The caller must use the Sandbox `use` scope under that organization and meet the existing managed-compute admission rules. The Git token service must prove it can mint a read-only token from the organization's own GitHub App integration. Cloud Agent Next must have the managed native provider, default-deny interception, a content-addressed Kilo2 release that declares fresh-allocation support, and UTS runtime handles. Do not treat local Docker networking or a test double as proof that a provider enforces this policy.

Send `POST /v1/sandboxes/preflight` with the same organization and body intended for `POST /v1/sandboxes`. For example:

```json
{
  "provider": "kilo-managed",
  "repositoryPolicy": "isolated-read-only",
  "repositories": [{ "platform": "github", "fullName": "example-org/example-repo", "branch": "main" }]
}
```

Preflight takes no idempotency key and neither registers a workspace nor allocates compute. Proceed only on HTTP `200` with `repositoryPolicy: "isolated-read-only"`, `provider: "kilo-managed"`, the exact `organizationId`, and the lowercased approved `repository`. The response also names the required `model`, currently `anthropic/claude-sonnet-4.6`. The isolated Gateway path uses Kilo-managed OpenRouter routing to Amazon Bedrock. Organization-required prompt guardrails can still use the platform's fixed Enkrypt endpoint; neither service follows redirects for this policy. Custom inference endpoints, remote tools, and model routing fallbacks are unsupported. This is a point-in-time check, not a reservation. Creation rechecks availability and pins the GitHub repository and integration to the workspace. A successful create/read includes `repositoryPolicy: "isolated-read-only"` and `persistence: "ephemeral"`; do not treat these fields as evidence that a starting sandbox is ready. An unsupported request, disabled policy, missing repository authority, or unavailable control is a refusal, not permission to omit the policy or switch providers. The policy cannot be added to or removed from an existing sandbox.

Use the canonical `https://github.com/OWNER/REPOSITORY.git` URL for Git clone/fetch. The policy allows the approved repository's smart-HTTP upload-pack only. Arbitrary REST/GraphQL reads and writes, Git push, LFS, submodules on other repositories, other SCM hosts, profiles, environment layers, and previews are unsupported. Supply a branch explicitly; checkout is not an exact-SHA attestation. The repository ID is bound at workspace creation; a name-only workflow grant is not evidence of continuity from earlier enrollment. Independent sessions need separate sandbox creates. Local files and processes may change while one allocation runs. On replacement, start from the managed image and re-clone rather than restoring workspace files, native session state, processes, environment variables, or old credentials. Server-side chat receipts, billing records, and allocation evidence can remain; freshness is not data erasure.

Credential-free tests qualify admission, policy selection, broker and Worker forwarding decisions, and managed lifecycle logic with synthetic dependencies. For an authorized development run, retain only sanitized evidence: exact revision and deployment, preflight echo, managed allocation IDs and image-only boot observations, successful fetch from the approved repository, and denial before upstream forwarding for a disposable write or an anonymous request to another fixture repository. Use synthetic file, process, environment and credential markers across a first allocation, a replacement, another workspace in the same organization, and another organization. Verify no markers or old credentials are usable in the other runtime. Record organization attribution and the exact allocation stop receipts separately. Until that provider evidence exists, do not claim live qualification or enable real Factory dispatch.

To stop an isolated repository sandbox, send `POST /v1/sandboxes/{id}/stop` with an `Idempotency-Key`. Reuse that key until the request returns `200` and `status: "stopped"`. That response confirms only the allocation targeted by the key (or confirmed absence), not the current state of the sandbox. Use a new stop key for a replacement.

### Billing and refusals

The verified grant organization is the payer: it becomes the request's organization, workspace payer, managed compute billing subject, and organization on the model route. The grant user remains the actor. Synthetic tests verify attribution, not a live debit. Select `kilo-managed` to exercise managed quota; AWS BYOC does not use the managed allocation quota.

| API response | Meaning |
|---|---|
| `403 quota_exceeded` | Managed compute admission refused the allocation because the payer is at its active-container cap. |
| `402 insufficient_credits` | Managed Factory compute admission refused the allocation for lack of credits, or the grant actor's effective balance under the organization (including any member allowance) is below the $1 minimum for a new turn. A replay of an already-admitted turn is not a new balance admission. |
| `503 compute_admission_unavailable` / `503 balance_unavailable` | The compute or balance check did not establish eligibility. Do not treat it as a confirmed quota or credit refusal. |

### Allocation cleanup evidence

Distinguish the public sandbox/worktree UUID from each physical `allocationId`. Keep the create key, canonical request digest, attempt fence, and any returned sandbox ID in private server-side state. Freeze further creates and turns for the attempt before reconciling. Never send a new key to resolve uncertainty.

| Case | Supported recovery and evidence |
|---|---|
| Lost create response | While still authorized and within 24 hours, repeat the identical create with the original key only if it is still safe to complete that create. A settled replay returns `201` and `Idempotent-Replayed: true` with the original public sandbox ID, not an allocation ID. `409 idempotency_in_progress` is pending; `409 idempotency_key_reused` is a conflict. When cancelling, do not replay an uncertain create: an unsettled claim can still launch compute. Hand the original attempt to a Cloud operator. |
| Stop or replacement | `POST /v1/sandboxes/:id/stop` accepts no body or `{}` and a separate stable `Idempotency-Key`. `202 stopping` with `Retry-After: 2` is pending; retry on `503 stop_unconfirmed` with the same key. `200 stopped` only settles the allocation (or no current allocation) bound when that key was accepted. A first stop after replacement binds the replacement. Neither a null receipt nor public `GET /v1/sandboxes/:id` proves that earlier compute stopped or that a queued create cannot still run. |
| Token expiry | `401 unauthorized` is not cleanup evidence. If the exact grant is still active, verify the pin, renew its token and retry the original stop key. Do not reuse another grant. |
| Revocation or access loss | Admission can return `403 organization_not_admitted`; loss during revalidation can return `401 unauthorized`. A verifier outage returns retryable `503`. A denied grant cannot use the public cleanup APIs; Cloud lease or session reconciliation can still request the fenced stop. None of these responses, an ambiguous `404`, `202 deleting`, or a chat stop is proof. Keep the attempt unresolved and require Cloud operator evidence. |

For local qualification, the **Cloud Agent Next operator**, not the Factory client, can correlate trusted records without a workflow bearer. In the disposable Cloud database, look up the `operation_ledgers` row with `domain = 'sandbox_v1'`, the grant's `kilo_user_id`, and `operation_key = JSON.stringify([organizationId, "sandboxes.create", grantId, createKey])` (the exact `formatSandboxV1OperationKey` encoding). Verify the org, original request digest against `canonical_result.requestSha256`, and original attempt window before reading only `canonical_result.resourceId`. This reservation precedes compute even if the HTTP reply was lost. Do not print the lookup key, full ledger row, or grant reference. A missing, expired, or replaced ledger row is not proof of absence.

From trusted Cloud Agent Worker code with the `SANDBOX_CONTROL` binding, resolve `sandboxIdForWorktree("worktree_" + resourceId)` and call `SANDBOX_CONTROL.getByName(sandboxId).readFactoryAllocationEvidence()`. This is a read-only internal Durable Object RPC, not a Factory HTTP endpoint. Match the returned `workspaceId`. Each entry includes the allocation ID, provider, provider allocation name, dispatch time, and a nullable provider-confirmed stop time. Use the last allocation ID as the `after` cursor until a page has fewer than 100 entries. The durable records survive replacement and do not require a live workflow bearer. Diagnostics are breadcrumbs, not the authoritative list.

Require `trackedFromAdoption: true`, a durable deletion or grant-denial fence (`fenced: true`), no pending launch, and terminal evidence for every dispatched allocation, including replacements. A dispatch is not evidence that the provider started. A timed-out provider call can finish late; do not infer completion from `launchPending: false` if an entry still has `providerCallUnsettled: true`. The supported Factory provider is `kilo-managed` (the default for Factory; BYOC is refused). Its stop ladder persists a fence in the provider's Durable Object for the exact allocation reference before checking or stopping the physical container. This rules out a late start for that allocation and permits an exact terminal receipt after a controller restart. A replacement allocation has a different reference and is not stopped by this fence. Do not treat a missing workspace, unavailable data, or a pre-qualification workspace as proof. Leave the attempt unresolved if any of the prerequisites cannot be confirmed. There is no automated Factory-facing receipt after revocation; do not enable dispatch on the strength of this operator procedure alone. Compute stop does not attest deletion of retained files or artifacts.

Allocation evidence and provider launch fences are retained for the lifetimes of their Durable Objects, including after workspace deletion. The Sandbox DO refuses to dispatch a new allocation after 256 evidence records and refuses a new provider call when that allocation has 16 unsettled calls. These refusals do not remove existing records or clear unsettled calls. The provider DO retains up to 256 exact fences. If asked to fence a new reference at capacity, it first durably blocks all subsequent launches for that provider DO, then continues checking or stopping only the requested allocation. A running replacement is not stopped by a fence for another reference. On upgrade, existing records above the limits are preserved but no more are added. Any rollback must preserve enforcement of the provider launch block. Do not clear these records or the launch block to recover capacity: that can make previous dispatches look absent or let delayed launches run. Treat exhaustion as an operator issue, not authorization to retry an uncertain Factory attempt with a new key.

Factory admission diagnostics log the route and actor class only, never grant IDs, tokens, prompts, or answers. Keep attempt and cleanup evidence redacted as well.

## Local Factory STS Handoff

1. From the Cloud checkout, complete the [local prerequisites](../DEVELOPMENT.md). For a standalone STS check run `KILO_PORT_OFFSET=auto pnpm dev:start local-auth`. For Factory's full `kilo-dev` flow, follow [sign-in and inventory setup](#local-factory-sign-in-and-inventory) instead; it starts `nextjs` with Web, Git Token Service and the identity services. Reuse an active stack from this checkout and restart STS once after updating to a revision that provisions Factory. Check `pnpm dev:status --json`: the identity stack applies the configured port offset, so read the STS and UTS ports there and use each port on `localhost` for its origin. At offset zero STS uses loopback port 8825 and UTS uses loopback port 8800. Use those literal loopback origins, do not follow redirects, and never use a tunnel or hosted fallback.
2. From the Cloud checkout, run `export FACTORY_STS_LOCAL_IDENTITY_FILE="$PWD/.wrangler/dev-auth/factory.identity"` before starting the separate Factory launcher. Only the **absolute path** is configuration. STS creates a same-user file with mode `0600` containing a single 43-character base64url proof. Factory's `scripts/cloud-dev.mjs` integration ([Factory #183](https://github.com/Kilo-Org/factory/issues/183)) should read it on startup in `kilo-dev` only, reject a missing, non-regular, non-owner-only or malformed file, and pass the proof to the local Worker in memory through its private launcher IPC. Do not write the proof into the Factory checkout, Wrangler config, logs, shell variables, or CLI arguments. `FACTORY_IDENTITY_DEV_SECRET` and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` are separate, and neither authenticates to STS. This STS step needs no PAT, personal login, or browser credential.
3. From the Factory server, send `POST` to `/v1/token` at the loopback STS origin using the STS port from `pnpm dev:status --json` (for example port 8825 on `localhost` at offset zero), with an `Authorization` header set to `Bearer`, followed by a space and `factory.` plus the proof from the file, and with `Content-Type: application/json`:

   ```json
   { "tokens": [{ "audience": "uts", "scope": "uts:workflow-token.mint" }] }
   ```

   Accept HTTP 200 only if the JSON has `status: "ok"` and **exactly one** `tokens` entry, with `status: "issued"`, matching `audience` and `scope`, a nonempty `token` and `jti`, and a future `expiresAt` (Unix seconds). A denied entry (`status: "denied"`, with `reason`) can also arrive inside HTTP 200. Treat that as a refusal; malformed responses and non-200 statuses are not issuances either. A missing, unregistered, or replaced proof returns `401` with `status: "identity_rejected"`. Factory has no bundle access.
4. After verifying the enrolled pin as described above, send `POST` to `/internal/workflow-tokens` at the loopback UTS origin using the UTS port from `pnpm dev:status --json` (for example port 8800 on `localhost` at offset zero), with an `Authorization` header carrying `Bearer` followed by a space and the returned STS `token`, and with `Content-Type: application/json`:

   ```json
   { "grant_id": "<approved grant UUID>", "scope": "cloud-agent-next:sandboxes.v1.use" }
   ```

   UTS verifies the STS caller, requires the active Factory grant to match the requesting workload, purpose, and scope, and rechecks Sandbox rollout and current organization authority. Another workload cannot use the Factory proof or mint from a Factory grant. Web can still request the same STS scope with its own identity for its existing `git-forge` flow. Accept HTTP 200 only with a nonempty `access_token`, `token_type: "Bearer"`, `audience: "cloud-agent-next"`, the exact requested `scope`, and a positive `expires_in` no greater than 300 seconds. Keep both tokens in memory; do not dispatch on refusal or an unexpected response. Renewal repeats the same server-to-server mint for the current pin, obtaining a fresh STS token as needed, including after browser sign-out. It never sends a cookie, browser assertion, or personal token. A revoked or mismatched grant cannot renew.

To rotate, stop the separate Factory process and the Cloud stack (`pnpm dev:stop`), then remove only `.wrangler/dev-auth/factory.identity` in Cloud. Restart the same Cloud service selection before starting Factory again. STS regenerates and registers the file at startup and refuses the old proof. Rotation affects future STS mints; it does not revoke already-issued tokens or the UTS grant.

## Dispatch And Recovery

Factory owns the activation, attempt fence, scheduling, and authorization of the human responder. Cloud owns consent, grant issuance and verification, and Sandbox execution and cleanup. Persist the verified binding server-side. Do not put grant references, bearer credentials, prompts, or answers into queue messages or logs.

The steps below describe the synthetic protocol while [Sandbox Qualification](#sandbox-qualification) blocks real dispatch.

1. Verify current authority at admission and before dispatch or token renewal, and recheck the pinned activation and attempt fence before any effect. Mint the Sandbox token using the [local Factory STS handoff](#local-factory-sts-handoff). The distinct `/internal/workflow-grants/verify-factory` route is for Cloud Agent Next, not Factory.
2. Send `Authorization: Bearer <Sandbox token>` and `X-Kilocode-OrganizationId: <approved organization UUID>` on Sandbox requests. Allocate one dedicated sandbox per fenced attempt, with exactly the approved GitHub repository and no environment or profile override. Create one chat with the first prompt; use `/messages` only for a new turn on that chat.
3. Persist a distinct, stable `Idempotency-Key` and the canonical request digest for each mutation before sending it. After a timeout, repeat the same operation with the same key and body while within the replay window. A `409` conflicting reuse requires reconciliation, not a new key for the same effect. The Sandbox create ledger publishes a 24-hour replay window; after it, reconcile via stored resource IDs and effects instead of assuming a replay is safe. Follow-up, question, and stop receipts remain available until the owning chat or workspace is permanently deleted. Expiring those receipts on a live resource could replay a turn or retarget a stop.
4. Persist sandbox and chat IDs, turn IDs, the event cursor, and pending interaction IDs with the attempt. `delivery: "queued"` on `/messages` acknowledges admission, not execution or a GitHub write. Read the turn and its digest to settle a message. Resume with the stored cursor on the same chat after renewing the token. If the feed reports an expired cursor, reconcile from current turn and interaction state; do not replay initial work. For a question, answer or reject the exact interaction ID after validating the responder. A `202` with `status: "accepted"` only acknowledges delivery; reconcile by reading the chat events and retrying with the same key until `status: "settled"` or an explicit stale or already-settled conflict. Rejection is not chat stop. Do not approve permission prompts or synthesize text answers to them.
5. On verification outage or throttling, honor `Retry-After` when present and retry with the same fenced operation and bounded backoff. Do not convert a transient failure into a new attempt. On cancellation, follow [Allocation cleanup evidence](#allocation-cleanup-evidence). Use a new stop key only for an intentional stop of a verified replacement. Do not fall back to Docker.

## Migration Gate

The **UTS identity-store operator** owns migration application and evidence; the **Cloud Agent Next operator** owns allocation reconciliation on rollback, and the **Factory operator** owns stopping dispatch. Record the named operators, approval, target identifiers, and release commit in the rollout ticket before starting. Hosted rollout is not approved by this document.

1. Test a fresh install and an upgrade through `drizzle/0122_factory_workflow_binding.sql` on disposable Postgres. The UTS `test/db/migrations.test.ts` and `test/db/privileges-*.test.ts` suites check bootstrap, upgrade under contention, and role privileges. Do not run `drizzle-kit migrate` or edit an already-applied migration.
2. Before deploying the dependent UTS Worker, verify **both identity stores** independently using their approved, pinned migration paths. The [UTS migration procedure](../services/uts/README.md#production-migrations-from-ci) describes the production CI gate and operator recovery. A passing production gate does not verify the other store. Record each store's status, exact pending list, and migration checksum. If a store is behind, dry-run and apply only the approved list, then re-read its ledger. If either store fails, stop before deploying UTS.
3. In each store confirm `uts.workflow_grants.factory_binding` is nullable `jsonb`; the app role can select and insert it but cannot update it. Verify schema and grant parity between stores. Retain the redacted evidence with the release; do not publish connection details. Rollback keeps the additive column and grant history intact.

## Hosted Sign-Off

1. Open a separate rollout change. Replace only the relevant development checks with explicit, default-off controls across Web enrollment, UTS grant and token routes, and Cloud Agent Next. Audit STS caller admission and workflow-token workload admission as well. Do not change the behavior of unrelated token classes or work-grant policies.
2. Configure the exact workload and environment: Web owns the consent handoff and recovery, Factory mints only `cloud-agent-next:sandboxes.v1.use`, and Cloud Agent Next alone verifies Factory grants. Match UTS `WORKFLOW_TOKEN_POLICIES` and STS audience/scope grants. Use explicit organization IDs in `SANDBOX_V1_ENABLED_IDS` in UTS and Cloud Agent Next and use the same organization allowlist for Web enrollment. No wildcard, shared cross-environment identity, or generic delegation. Regenerate and inspect compiled STS policy and Worker configuration in review.
3. Stage before production. Confirm Sandbox uses a wrapper release that recognizes Factory question frames. Obtain explicit authorization for disposable organizations and repositories. Collect redacted evidence of cross-tenant isolation, organization billing, organization GitHub App identity, exact checkout, authorized writes, token renewal after sign-out, question/reply and rejection, cancellation, and revocation. Obtain separate sign-off from the Factory, UTS, and Cloud Agent Next owners before production admission.
4. To roll back, stop new Factory dispatch and enrollment first. Preserve stop, verification, and revocation paths while reconciling in-flight and ambiguously acknowledged attempts. Verify each fenced allocation stopped or is absent before withdrawing the new permissions. Do not drop grant records, retry uncertain writes blindly, or remove the ability to reconcile while work remains.
