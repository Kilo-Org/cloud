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
export UTS_BROWSER_SESSIONS=on EMAIL_SIGNUPS_ENABLED=true
```

1. Follow [local setup](../DEVELOPMENT.md) with a disposable PostgreSQL and Redis. Run `pnpm dev:mock-github` in a separate terminal. Run `KILO_PORT_OFFSET=auto pnpm dev:env nextjs`, `pnpm test:db`, then set `KILO_DEV_ORIGIN` to the generated Web origin (including offset). Put the above settings in the worktree's ignored, mode-0600 `.env.development.local` **after** environment generation, without the `export` keyword, using the actual generated values, not shell expressions. Keep them out of tmux arguments. Use a fresh tmux server or ensure it has no conflicting environment. Run `KILO_PORT_OFFSET=auto pnpm dev:start nextjs`. Check `pnpm dev:status --json` for Web, Git Token Service and the [local identity stack](../DEVELOPMENT.md#local-identity-stack). The launcher pins Web and Git Token Service to loopback, rejects a conflicting Web origin, disables Web dev request traces for this session and writes only identity settings to Git Token Service's private dev vars. Use a trusted machine and dedicated browser profile: localhost cookies span ports, so Factory and UTS must be trusted local processes. Factory does not forward browser cookies to either adapter. Never use a tunnel or untrusted localhost service. Remove the added entries after testing.
2. Prefer offset zero (Web 3000, Git Token Service 8802). With offset 400 use 3400 and 9202, respectively. UTS ports are fixed. For email sign-in the UTS Web resolver on localhost:3000 must reach this same Web instance; use zero offset or an isolated loopback forward from free port 3000 to the offset Web. Never use another worktree's resolver. Factory has its own port: the **only** callback is `http://localhost:8788/auth/callback`, or the same literal URL with `8788` replaced by the matching `FACTORY_CLOUD_PORT` on all three servers. Restart after changing settings.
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

4. From Factory, install its pinned dependencies and run `FACTORY_CLOUD_IDENTITY=kilo-dev KILO_DEV_ORIGIN=http://localhost:3000 GIT_TOKEN_DEV_ORIGIN=http://localhost:8802 make start-cloud` with the same port, identity secret and workflow settings. The launcher probes Web `GET /api/factory-auth/ready` and Git Token Service `GET /factory/repositories/ready` with `Authorization: Bearer <FACTORY_IDENTITY_DEV_SECRET>`. Expect HTTP 200 and `{"contract":"factory-identity-v1","environment":"development"}` and `{"contract":"factory-repositories-v1","environment":"development"}` respectively. No fallback to fixture mode. Web exchanges a 60-second single-use S256 code. Server POSTs use the same bearer; Web access requires `loginId` and `kiloUserId`, inventory requires `X-Factory-Login-Id` and the exact verified subject, organization and integration. Never log login proofs or callback queries.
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

Start the [local identity stack](../DEVELOPMENT.md#local-identity-stack) and run Web on loopback with `UTS_BROWSER_SESSIONS=on` and local Redis for approval state. Use a synthetic organization in the Sandbox allowlists and the local Factory workflow policy in UTS. Set `FACTORY_WORKFLOW_DEV_DEPLOYMENT`, `FACTORY_WORKFLOW_DEV_ORGANIZATION_ID`, and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` on Web. Use a dedicated secret of 32 random bytes encoded as unpadded base64url. Share it with the local Factory **server** only, never with Designer or the browser. Do not use these settings to enable a Vercel deployment.

Factory must persist an immutable pending activation before it calls `POST /api/internal/factory/workflow-approval` with the handoff bearer and the following body. Use its verified Kilo subject, a positive pinned workflow revision, UUIDs for organization and all three Factory IDs, and a lowercase `owner/repo` approved for that organization. Do not send a generic target or scopes.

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

The five-minute window limits browser consent, not Redis retention. The development-only records have no TTL: they remember used activations (including denied or expired requests that have no UTS grant) and let Web reconcile or withdraw consent after sign-out. Expiring them without a separate durable record would let an old activation open a fresh consent window. Before hosted rollout, define durable activation tombstones and a retention policy that preserves revocation and still rejects old activation IDs.

On disable, delete, supersession, or owner or repository change, fence dispatch first and send the same request with `action: "revoke"`. Use the original Web origin and deployment identity: they let Web find or cancel the same grant even if Redis loses the approval. Retry until revoked; `202` with `status: "revoking"` is not proof of revocation. If the Factory-side activation commit fails, use the same revoke path for the orphan. The initiating user can also withdraw consent from the approval page. Do not store the grant reference in the browser or enable an obsolete activation if a late approval arrives.

### Browser regression test

Use the disposable Web, UTS, PostgreSQL and Redis setup above, including the synthetic `example-alpha/first` repository and organization membership. Block non-loopback network egress for the fixture stack and Chrome, including during sign-in and test execution. The separate Factory worker and D1 setup are not needed: the test sends Factory's authenticated `begin` and `status` requests directly to local Web. Nothing dispatches a workflow. With `FACTORY_IDENTITY_DEV_SECRET` unset, the test can use the seeded repository inventory without a GitHub service.

Use a fresh Chrome profile to sign in with the synthetic account via UTS, not fake login. The Chrome test and the recorder command below send non-loopback traffic to an unused local proxy port; keep port 1 unused. Exit the recorder after sign-in. Use the actual local Web port. Keep the storage state private and outside Git; it contains session cookies.

```sh
pnpm --filter web exec playwright codegen --channel=chrome \
  --proxy-server=http://127.0.0.1:1 --proxy-bypass=localhost,127.0.0.1 \
  --save-storage=/private/path/factory-auth.json 'http://localhost:3000/users/sign_in?uts=1'
```

In a private environment file set the same `FACTORY_WORKFLOW_DEV_DEPLOYMENT`, `FACTORY_WORKFLOW_DEV_ORGANIZATION_ID`, and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` as Web. Also set `FACTORY_WORKFLOW_E2E_USER_ID` to the seeded account's Kilo subject, `FACTORY_WORKFLOW_E2E_STORAGE_STATE` to the saved storage state path, and `FACTORY_WORKFLOW_E2E_BASE_URL` to the local Web origin if it is not `http://localhost:3000`. Then run:

```sh
pnpm --filter web exec node --env-file=/private/path/factory-test.env node_modules/@playwright/test/cli.js test --config=playwright.factory-approval.config.ts
```

The test uses a fresh activation each run. It checks the native approval and withdrawal POSTs and the cookie-free handoff status of that same activation. It also follows a browser link from the approval page to a separate loopback origin and checks that the receiver sees no `Referer`. Share only inspected, sanitized evidence, not raw Playwright diagnostics or browser state. Dispose of the fixture data, private settings and browser state after testing.

## Sessionless Dispatch Verification

This contract is for `kilo-dev` only. Use `POST /api/internal/factory/workflow-approval` at the original, trusted loopback Web origin. Authenticate with the same dedicated deployment handoff bearer; never forward `Cookie` or `Origin` or substitute the Factory inventory credential. Use the same fields as `begin`, with `action: "verify"` and the exact `grantId` and `integrationId` UUIDs from the enrolled pin. Do not send scopes, tokens, a generic target, or browser-supplied fields.

| Result | Factory handling |
|---|---|
| `200` with `status: "verified"` plus `deployment`, `userId`, `organizationId`, `workflowRevision`, `factory`, `grantId`, and `integrationId` | Accept only an exact match with the current server-side pin. Recheck the activation and attempt fence after the call and before any effect. This is a point-in-time answer, not a credential or a lease. |
| `403` with `error: "dispatch_denied"` | Do not dispatch. If the exact enrolled pin was refused, fence it and reconcile or retire it before allowing dispatch again. Require fresh approval for invalidated consent. Do not reuse the result of another verification. |
| `503` with `error: "dispatch_unavailable"` | Do not dispatch or retire consent solely on this evidence. Retry the same fenced operation with bounded backoff. Treat transport failure and matching issuance still in progress within the consent window as unavailable. |
| `400`, `401`, `403` with `error: "forbidden"`, `404`, `413`, or an unexpected/malformed response | Do not dispatch. Treat request, credential, configuration, and protocol errors separately from confirmed consent refusal. `403 forbidden` means the requested deployment or organization does not match Web configuration. |

Web checks the existing approval and grant ID, then calls UTS's existing Web-only recovery endpoint to confirm the grant is still active, including UTS's live membership and applicable SSO checks. UTS marks a definitive inactive grant with `X-Kilo-Factory-Grant-Inactive: true` on its existing `404`; a bare `404` is unavailable for both `status` and `verify`. Run matching Cloud Web and UTS revisions locally. After UTS answers, Web checks current Kilo organization eligibility and the pinned organization App integration, installation, repository and SSO policy, then confirms the approval record is unchanged. These reads span services; they are not an atomic snapshot or a guarantee about subsequent changes. UTS independently rechecks the grant on token mint. No browser session, delegated user token, PAT, or personal GitHub fallback is used. The five-minute deadline expires an unapproved consent attempt, not an issued workflow grant. UTS enforces the lifetime of the short-lived Sandbox tokens it mints.

At consent, Web records the effective SSO requirement, source, WorkOS organization, and domains, not a browser credential. For a matching pin, Web checks for SSO drift even if issuance is incomplete, live inventory is not yet confirmed, or grant or repository verification fails. Detected drift fences the activation and attempts to revoke the exact UTS grant. Once fenced, policy rollback cannot reopen the activation. If revocation cannot be confirmed, keep the activation fenced and retry `status` or `revoke` until it reports `revoked`. A failed SSO check does not turn a confirmed refusal into an outage. Verification requires both a consent-time SSO pin and live inventory confirmation. `status` can confirm a cached repository pin against live inventory for the same integration, installation, and repository. The verifier does not record policy changes it could not observe. Factory must use a new activation and consent after retirement, even if the same repository and owner become eligible again.

[Factory #183](https://github.com/Kilo-Org/factory/issues/183) consumes this result for the exact current pin; [#184](https://github.com/Kilo-Org/factory/issues/184) owns the atomic activation and attempt fence. Web can refuse invalid Cloud consent but cannot inspect Factory's current or superseded controller state. Do not enable hosted admission or use the Cloud Agent-only UTS verifier from Factory.

The synthetic Cloud fixture is `apps/web/src/lib/factory-workflows/approval.test.ts`: a disposable `Synthetic Factory Team`, its `acme/example` repository in organization installation `12345`, a generated activation and grant UUID, and a mock Web-to-UTS response. The fixture approves through the browser handler, then verifies with no browser state. Use the table above for Factory contract fixtures: exact success, mismatched echo, definite refusal (including revoked grant or changed SSO), and retryable failure after an earlier success. No live repository, IdP, model, or deployment is needed.

## Local Factory STS Handoff

1. From the Cloud checkout, complete the [local prerequisites](../DEVELOPMENT.md). For a standalone STS check run `KILO_PORT_OFFSET=auto pnpm dev:start local-auth`. For Factory's full `kilo-dev` flow, follow [sign-in and inventory setup](#local-factory-sign-in-and-inventory) instead; it starts `nextjs` with Web, Git Token Service and the identity services. Reuse an active stack from this checkout and restart STS once after updating to a revision that provisions Factory. Check `pnpm dev:status --json`: the identity ports do not use the application offset. STS is `http://localhost:8825`, and UTS is `http://localhost:8800`. Use these literal loopback origins, do not follow redirects, and never use a tunnel or hosted fallback.
2. From the Cloud checkout, run `export FACTORY_STS_LOCAL_IDENTITY_FILE="$PWD/.wrangler/dev-auth/factory.identity"` before starting the separate Factory launcher. Only the **absolute path** is configuration. STS creates a same-user file with mode `0600` containing a single 43-character base64url proof. Factory's `scripts/cloud-dev.mjs` integration ([Factory #183](https://github.com/Kilo-Org/factory/issues/183)) should read it on startup in `kilo-dev` only, reject a missing, non-regular, non-owner-only or malformed file, and pass the proof to the local Worker in memory through its private launcher IPC. Do not write the proof into the Factory checkout, Wrangler config, logs, shell variables, or CLI arguments. `FACTORY_IDENTITY_DEV_SECRET` and `FACTORY_WORKFLOW_DEV_HANDOFF_SECRET` are separate, and neither authenticates to STS. This STS step needs no PAT, personal login, or browser credential.
3. From the Factory server, send `POST http://localhost:8825/v1/token` with `Authorization: Bearer factory.<proof from the file>` and `Content-Type: application/json`:

   ```json
   { "tokens": [{ "audience": "uts", "scope": "uts:workflow-token.mint" }] }
   ```

   Accept HTTP 200 only if the JSON has `status: "ok"` and **exactly one** `tokens` entry, with `status: "issued"`, matching `audience` and `scope`, a nonempty `token` and `jti`, and a future `expiresAt` (Unix seconds). A denied entry (`status: "denied"`, with `reason`) can also arrive inside HTTP 200. Treat that as a refusal; malformed responses and non-200 statuses are not issuances either. A missing, unregistered, or replaced proof returns `401` with `status: "identity_rejected"`. Factory has no bundle access.
4. After verifying the enrolled pin as described above, use the returned STS `token` as `Authorization: Bearer <STS token>` for `POST http://localhost:8800/internal/workflow-tokens` with `Content-Type: application/json`:

   ```json
   { "grant_id": "<approved grant UUID>", "scope": "cloud-agent-next:sandboxes.v1.use" }
   ```

   UTS verifies the STS caller, requires the active Factory grant to match the requesting workload, purpose, and scope, and rechecks Sandbox rollout and current organization authority. Another workload cannot use the Factory proof or mint from a Factory grant. Web can still request the same STS scope with its own identity for its existing `git-forge` flow. Accept HTTP 200 only with a nonempty `access_token`, `token_type: "Bearer"`, `audience: "cloud-agent-next"`, the exact requested `scope`, and a positive `expires_in` no greater than 300 seconds. Keep both tokens in memory; do not dispatch on refusal or an unexpected response. Renewal repeats the same server-to-server mint for the current pin, obtaining a fresh STS token as needed, including after browser sign-out. It never sends a cookie, browser assertion, or personal token. A revoked or mismatched grant cannot renew.

To rotate, stop the separate Factory process and the Cloud stack (`pnpm dev:stop`), then remove only `.wrangler/dev-auth/factory.identity` in Cloud. Restart the same Cloud service selection before starting Factory again. STS regenerates and registers the file at startup and refuses the old proof. Rotation affects future STS mints; it does not revoke already-issued tokens or the UTS grant.

## Dispatch And Recovery

Factory owns the activation, attempt fence, scheduling, and authorization of the human responder. Cloud owns consent, grant issuance and verification, and Sandbox execution and cleanup. Persist the verified binding server-side. Do not put grant references, bearer credentials, prompts, or answers into queue messages or logs.

1. Verify current authority at admission and before dispatch or token renewal, and recheck the pinned activation and attempt fence before any effect. Mint the Sandbox token using the [local Factory STS handoff](#local-factory-sts-handoff). The distinct `/internal/workflow-grants/verify-factory` route is for Cloud Agent Next, not Factory.
2. Send `Authorization: Bearer <Sandbox token>` and `X-Kilocode-OrganizationId: <approved organization UUID>` on Sandbox requests. Allocate one dedicated sandbox per fenced attempt, with exactly the approved GitHub repository and no environment or profile override. Create one chat with the first prompt; use `/messages` only for a new turn on that chat.
3. Persist a distinct, stable `Idempotency-Key` and the canonical request digest for each mutation before sending it. After a timeout, repeat the same operation with the same key and body while within the replay window. A `409` conflicting reuse requires reconciliation, not a new key for the same effect. The Sandbox create ledger publishes a 24-hour replay window; after it, reconcile via stored resource IDs and effects instead of assuming a replay is safe. Follow-up, question, and stop receipts remain available until the owning chat or workspace is permanently deleted. Expiring those receipts on a live resource could replay a turn or retarget a stop.
4. Persist sandbox and chat IDs, turn IDs, the event cursor, and pending interaction IDs with the attempt. `delivery: "queued"` on `/messages` acknowledges admission, not execution or a GitHub write. Read the turn and its digest to settle a message. Resume with the stored cursor on the same chat after renewing the token. If the feed reports an expired cursor, reconcile from current turn and interaction state; do not replay initial work. For a question, answer or reject the exact interaction ID after validating the responder. A `202` with `status: "accepted"` only acknowledges delivery; reconcile by reading the chat events and retrying with the same key until `status: "settled"` or an explicit stale or already-settled conflict. Rejection is not chat stop. Do not approve permission prompts or synthesize text answers to them.
5. On verification outage or throttling, honor `Retry-After` when present and retry with the same fenced operation and bounded backoff. Do not convert a transient failure into a new attempt. On cancellation, call the existing chat and sandbox stop APIs. Retry sandbox stop with the same key after `202`. `status: "stopped"` confirms only the allocation originally bound to that key: a retry never stops or confirms termination of a replacement. Check current sandbox state before declaring cleanup complete. Use a new key only for an intentional stop of a verified replacement. A chat stop acknowledgment, revocation, or permission denial is not evidence the provider stopped. Do not fall back to Docker.

## Migration Gate

The **UTS identity-store operator** owns migration application and evidence; the **Cloud Agent Next operator** owns allocation reconciliation on rollback, and the **Factory operator** owns stopping dispatch. Record the named operators, approval, target identifiers, and release commit in the rollout ticket before starting. Hosted rollout is not approved by this document.

1. Test a fresh install and an upgrade through `drizzle/0122_factory_workflow_binding.sql` on disposable Postgres. The UTS `test/db/migrations.test.ts` and `test/db/privileges.test.ts` suites check bootstrap, upgrade under contention, and role privileges. Do not run `drizzle-kit migrate` or edit an already-applied migration.
2. Before deploying the dependent UTS Worker, verify **both identity stores** independently using their approved, pinned migration paths. The [UTS migration procedure](../services/uts/README.md#production-migrations-from-ci) describes the production CI gate and operator recovery. A passing production gate does not verify the other store. Record each store's status, exact pending list, and migration checksum. If a store is behind, dry-run and apply only the approved list, then re-read its ledger. If either store fails, stop before deploying UTS.
3. In each store confirm `uts.workflow_grants.factory_binding` is nullable `jsonb`; the app role can select and insert it but cannot update it. Verify schema and grant parity between stores. Retain the redacted evidence with the release; do not publish connection details. Rollback keeps the additive column and grant history intact.

## Hosted Sign-Off

1. Open a separate rollout change. Replace only the relevant development checks with explicit, default-off controls across Web enrollment, UTS grant and token routes, and Cloud Agent Next. Audit STS caller admission and workflow-token workload admission as well. Do not change the behavior of unrelated token classes or work-grant policies.
2. Configure the exact workload and environment: Web owns the consent handoff and recovery, Factory mints only `cloud-agent-next:sandboxes.v1.use`, and Cloud Agent Next alone verifies Factory grants. Match UTS `WORKFLOW_TOKEN_POLICIES` and STS audience/scope grants. Use explicit organization IDs in `SANDBOX_V1_ENABLED_IDS` in UTS and Cloud Agent Next and use the same organization allowlist for Web enrollment. No wildcard, shared cross-environment identity, or generic delegation. Regenerate and inspect compiled STS policy and Worker configuration in review.
3. Stage before production. Confirm Sandbox uses a wrapper release that recognizes Factory question frames. Obtain explicit authorization for disposable organizations and repositories. Collect redacted evidence of cross-tenant isolation, organization billing, organization GitHub App identity, exact checkout, authorized writes, token renewal after sign-out, question/reply and rejection, cancellation, and revocation. Obtain separate sign-off from the Factory, UTS, and Cloud Agent Next owners before production admission.
4. To roll back, stop new Factory dispatch and enrollment first. Preserve stop, verification, and revocation paths while reconciling in-flight and ambiguously acknowledged attempts. Verify each fenced allocation stopped or is absent before withdrawing the new permissions. Do not drop grant records, retry uncertain writes blindly, or remove the ability to reconcile while work remains.
