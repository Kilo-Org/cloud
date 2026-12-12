```txt
pnpm install
pnpm run dev
```

```txt
pnpm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
pnpm run cf-typegen
```

## Local development

From the repository root, start the isolated identity workers and Session Ingest:

```bash
pnpm dev:start local-auth cloudflare-session-ingest
```

The local renderer binds Session Ingest to `sts-local`. The local secret manager seeds synthetic
values for the workload; do not populate a Secrets Store or copy production credentials. Use a
local UTS token to exercise authenticated user routes.

## Session share signing secret

Production reads runtime secrets only from STS.

## Session access invalidation credentials

Web calls `POST /internal/session-access/invalidate` with an STS service token in
`Authorization: Bearer` (`SESSION_INGEST_SENDER_AUTH=sts`, `src/session-access-invalidate-auth.ts`).
The shared `X-Internal-Secret` is no longer accepted on this route; the cloud-agent session routes
use their own `SESSION_INGEST_CALLER_ACCEPT` switch, which production sets to `binding-only`.

The STS token must carry audience `session-ingest`, scope
`session-ingest:session-access.invalidate` and the `web` workload, from the issuer of
`STS_ENVIRONMENT` (`production`, or the local loopback stack in development).
`GET /.well-known/oauth-protected-resource` serves the RFC 9728 document that every STS challenge
names. Admissions are counted in `kilo_internal_auth` lines (`@kilocode/worker-utils`, aggregated
per minute; the first admission of a bucket is written at once) under route `cloud_agent_internal`,
as before and as the other internal routes, with `auth` `sts` and `caller`, which for `sts` is the
verified workload. A refusal logs `internal_receiver_sts_refused` with the receiver, route label,
status and rule. Neither carries a credential.

## Web active-sessions and notification credentials

These routes require separate user authorization. The STS service bearer goes in
`X-Kilo-Service-Authorization`, not `Authorization`, and must identify the `web` workload with
audience `session-ingest` and the exact route scope:

| Route | STS scope |
|---|---|
| `GET /api/sessions/active` | `session-ingest:active-sessions.read` |
| `POST /api/session/:sessionId/rename-notify` | `session-ingest:session-rename.notify` |
| `POST /api/workspaces/notify` | `session-ingest:workspace-updates.notify` |

Production Web holds these grants. Production always requires the exact `web`
STS proof beside the user proof and refuses the shared secret. Deploy the workspace grant before
or with Web. Without it, tab writes still persist but other browsers do not receive the live update.

Every mode checks workspace ownership and tenant access for the entire batch before delivery.
There is no single-workspace notification route.

Scoped rename needs no auth-family switch: the receiver admits it with UTS user admission and a
valid STS web-route configuration, and Web requires both `SESSION_INGEST_RENAME_SENDER_AUTH=sts`
and `SESSION_INGEST_RENAME_NOTIFY_TOKEN_ISSUER=uts`.
The scoped rename user bearer must authorize the target session; the service token cannot substitute
for it. Both STS-capable receivers (`legacy-and-sts` and `sts-only`) admit and advertise the scoped
arm; `legacy-only`, unset, `disabled` or an invalid mode refuse it.

Outside production, the credential selector still controls legacy and STS acceptance. It cannot
relax the production receiver.

## Cloud Agent Next caller credentials

`SESSION_INGEST_CALLER_ACCEPT` controls only `/internal/cloud-agent/v1/*` and
`/internal/session/:sessionId/export`. Unset, empty or `legacy-only` keeps the internal secret
check. `legacy-and-binding` also accepts `props: { caller: 'cloud-agent-next' }` on the service
binding, and `binding-only` requires those props. Scoped session routes still require the user JWT.
When binding admission is enabled, the caller is checked before the JWT lookup.

Production deploys `binding-only`, and Cloud Agent Next sets
`SESSION_INGEST_CALLER_AUTH=binding`, sending over its `SESSION_INGEST` binding with
`props: { caller: 'cloud-agent-next' }`. The shared key is refused. A rollback that returns
`legacy-and-binding` or `legacy-only` must first restore and deploy the `INTERNAL_API_SECRET`
grant in `services/sts/policy/session-ingest.yaml`: this Worker reads every secret over STS only,
so without the grant the internal routes answer 503, and the retained Secrets Store binding does
not serve them. Restore `legacy-and-binding` first if necessary, then unset the sender switch.

`SESSION_INGEST_RPC_CALLER_ACCEPT` is separate: unset, empty or `open` preserves tokenless RPC;
`binding-only` requires the same caller props on every RPC method. Restore `open` to roll it back.

## Session export (authenticated)

Use a Kilo user JWT to fetch session data by `session_id`:

```http
GET /api/session/:sessionId/export
Authorization: Bearer <user-jwt>
```

Returns the session ingest payload from the SessionIngestDO for that user.

## Closed turns (`session_close`)

Clients send the following item in the existing session ingest envelope. The authenticated user and envelope session remain the identity boundary; children close in their own sessions.

```json
{
  "type": "session_close",
  "data": {
    "reason": "completed",
    "turnId": "msg_start",
    "requestedModel": { "providerID": "kilo", "modelID": "kilo-auto/free", "variant": "high" },
    "isAuto": true,
    "continuationIds": ["msg_compaction", "msg_subtask"]
  }
}
```

`reason` is required: completed, error, interrupted or superseded. All attribution fields are optional. `turnId` is the starting user message ID, reused on retries. `requestedModel` preserves the starting selection object, including optional variant; it is not the resolved model. Each model component is a nonempty string of at most 256 characters without C0/DEL controls. `isAuto` is a boolean. `continuationIds` contains at most 64 message IDs; duplicates and the starting ID are removed on persistence. Message IDs follow the existing stored-message identity rules (msg prefix, no slash or NUL, at most 64 UTF-8 bytes). Invalid attribution fields are dropped independently while a valid reason still ingests.

Legacy reason-only closes are accepted and create no fabricated turn row. A valid turn writes `session_closed_turns`, keyed by (session_id, kilo_user_id, turn_message_id); duplicate/replayed closes keep the first row. Missing model/Auto are NULL; missing continuations are empty. Close time is server ingest time, retained on queue replay. Organization is read from the owned session row, never from the payload. The writer locks and rechecks account, session scope and organization membership, so a revoked scope or erased account cannot acquire a new row. Personal sessions retain a NULL organization. The (organization_id, closed_at) index supports time-window reports. Session deletion cascades to the rows; account anonymization explicitly erases attribution.

Direct ingest awaits the turn write after the existing metadata projection. A failed turn write stages the batch for queue retry; notification work still runs. Metadata remains best-effort in direct ingest, so a failed metadata projection leaves the organization currently stored on the session. Queue processing awaits the turn write before acknowledging or deleting the staged upload. It keeps the first close per turn and writes up to 100 turns per statement in one transaction; the number of closes in one staged upload is otherwise bounded only by the staging size limit. A staged upload that fails to parse is acknowledged without a replay, so the closes from chunks already committed to the DO are written first, after the partial metadata flush; if that write fails, the upload is retried instead. The DO re-emits closes before its stale-item guard, so late distinct-turn closes and retries still reach PostgreSQL even though the item store keeps one session_close row. Write errors retain only a validated SQLSTATE, without producer values.

Deploy and verify the receiver before clients send closed turns. Shared migration `0472_session_closed_turns` creates the table. Apply the shared migrations to the local database before running the PostgreSQL regression (`test:postgres`).
