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

| Field | Rules |
|---|---|
| `reason` | Required: completed, error, interrupted or superseded. |
| `turnId` | The user message ID that started the turn, reused on retries. Without it, the close is a legacy close and no turn row is written. |
| `requestedModel` | The model selection the turn started with, not the resolved model. `providerID`, `modelID` and optional `variant` are each 1 to 256 characters without control characters. |
| `isAuto` | Boolean. |
| `continuationIds` | At most 64 later user message IDs the turn continued under. Duplicates and the starting ID are removed when stored. |

Message IDs follow the stored-message identity rules: `msg` prefix, no slash or NUL, at most 64 bytes once JSON-escaped. An invalid attribution field is dropped on its own; the close still ingests if its reason is valid.

### Storage

- A close that names its turn writes one `session_closed_turns` row, keyed by (kilo_user_id, session_id, turn_message_id). A replayed close keeps the first row.
- A missing model or Auto flag is stored as NULL; missing continuations as an empty list.
- The close time is the server ingest time, kept across queue retries.
- The organization comes from the locked session row, never from the payload. Personal sessions store NULL.
- The writer locks and rechecks the account, session scope and organization membership, so a revoked scope or erased account cannot add a row. A refused write logs `closed_turns_not_recorded`.
- The (organization_id, closed_at) index serves time-window reports.
- Deleting a session cascades to its rows; account anonymization deletes the user's rows.

### Failure and replay

- Direct ingest writes the turns after the metadata projection and before responding. If the write fails, the batch is staged for a queue retry; notification work still runs. The metadata projection stays best-effort, so if it fails the row carries the organization already on the session.
- When the DO accepts every chunk, the queue consumer writes their turns before it deletes the staged upload, up to 100 turns per statement in one transaction.
- When the DO refuses a scoped upload because its scope changed, the closes from chunks it already accepted are written before the upload is acknowledged; the scope recheck records nothing for a moved session or a revoked membership. A refusal for a deleted session or a refused staging records no closes.
- A staged upload that fails to parse is acknowledged without a replay, so the closes from chunks the DO already accepted are written first. If that write fails, the upload is retried instead.
- Write errors keep only the SQLSTATE, never producer values.

Deploy and verify the receiver before clients send closed turns. Shared migration `0480_session_closed_turns` creates the table. Apply the shared migrations to the local database before running the PostgreSQL regression (`test:postgres`).
