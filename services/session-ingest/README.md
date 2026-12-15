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
authenticate the Cloud Agent Next service binding in production.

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
valid STS web-route configuration. Web sends both proofs in confirmed production and when local
development uses the registered STS issuer and loopback Worker.
The scoped rename user bearer must authorize the target session; the service token cannot substitute
for it. The scoped arm is advertised only when the receiver can verify the route-scoped STS proof.

## Cloud Agent Next caller credentials

Production requires the Cloud Agent Next service binding with `props: { caller: 'cloud-agent-next' }` on `/internal/cloud-agent/v1/*` and `/internal/session/:sessionId/export`. The scoped session routes also require the user JWT. Local development can use the shared key.

`SESSION_INGEST_RPC_CALLER_ACCEPT` is separate: unset, empty or `open` preserves tokenless RPC;
`binding-only` requires the same caller props on every RPC method. Restore `open` to roll it back.

## Session export (authenticated)

Use a Kilo user JWT to fetch session data by `session_id`:

```http
GET /api/session/:sessionId/export
Authorization: Bearer <user-jwt>
```

Returns the session ingest payload from the SessionIngestDO for that user.
