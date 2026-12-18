# Factory Workflow Rollout

The Cloud integration is for local qualification only. Keep hosted enrollment and dispatch disabled. The linked [Factory enrollment](https://github.com/Kilo-Org/factory/issues/177) and [executor](https://github.com/Kilo-Org/factory/issues/178) changes are separate. Factory's local Docker path does not use Kilo Web, STS, UTS, or Sandbox v1.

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

Open the returned five-minute `approvalUrl` in the browser. Signing in does not grant execution authority. Only the initiating user can confirm the named activation and payer with a live Kilo session. Use the same server request with `action: "status"` to fetch the verified grant reference and binding. Only `status: "approved"` returns `grantId`, `organizationId`, `factory`, and `workflowRevision`. Enable dispatch only if the exact pending activation is still current. After a lost response, retry or read status with the identical binding rather than starting another approval. A denied, expired, changed, or replaced request must not enable dispatch.

The five-minute window limits browser consent, not Redis retention. The development-only records have no TTL: they remember used activations (including denied or expired requests that have no UTS grant) and let Web reconcile or withdraw consent after sign-out. Expiring them without a separate durable record would let an old activation open a fresh consent window. Before hosted rollout, define durable activation tombstones and a retention policy that preserves revocation and still rejects old activation IDs.

On disable, delete, supersession, or owner or repository change, fence dispatch first and send the same request with `action: "revoke"`. Use the original Web origin and deployment identity: they let Web find or cancel the same grant even if Redis loses the approval. Retry until revoked; `202` with `status: "revoking"` is not proof of revocation. If the Factory-side activation commit fails, use the same revoke path for the orphan. The initiating user can also withdraw consent from the approval page. Do not store the grant reference in the browser or enable an obsolete activation if a late approval arrives.

## Dispatch And Recovery

Factory owns the activation, attempt fence, scheduling, and authorization of the human responder. Cloud owns consent, grant issuance and verification, and Sandbox execution and cleanup. Persist the verified binding server-side. Do not put grant references, bearer credentials, prompts, or answers into queue messages or logs.

1. Recheck the pinned activation and attempt before dispatch. Mint with `POST /internal/workflow-tokens` on UTS. Use the Factory STS workload with audience `uts` and scope `uts:workflow-token.mint`, and send `{ "grant_id": "<grant UUID>", "scope": "cloud-agent-next:sandboxes.v1.use" }`. Keep the short-lived Sandbox token in memory. The distinct `/internal/workflow-grants/verify-factory` route is for Cloud Agent Next, not Factory.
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
