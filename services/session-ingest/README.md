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

Production reads runtime secrets only from STS. Staging remains closed and has neither source
bound. The existing production Secrets Store bindings remain configured but are not read.

## Session access invalidation credentials

Web calls `POST /internal/session-access/invalidate` with an STS service token in
`Authorization: Bearer` (`SESSION_INGEST_SENDER_AUTH=sts`, `src/session-access-invalidate-auth.ts`).
The shared `X-Internal-Secret` is no longer accepted on this route; the other internal routes keep
it.

The STS token must carry audience `session-ingest`, scope
`session-ingest:session-access.invalidate` and the `web` workload, from the issuer of
`STS_ENVIRONMENT` (`production` only: staging is closed, and the local stack runs as staging).
`GET /.well-known/oauth-protected-resource` serves the RFC 9728 document that every STS challenge
names. Admissions are counted in `kilo_internal_auth` lines (`@kilocode/worker-utils`, aggregated
per minute; the first admission of a bucket is written at once) under route `cloud_agent_internal`,
as before and as the other internal routes, with `auth` `sts` and `caller`, which for `sts` is the
verified workload. A refusal logs `session_access_invalidate_sts_refused` with the status and
rule. Neither carries a credential.

## Web active-sessions and notification credentials

These routes require separate user authorization. The STS service bearer goes in
`X-Kilo-Service-Authorization`, not `Authorization`, and must identify the `web` workload with
audience `session-ingest` and the exact route scope:

| Route | STS scope |
|---|---|
| `GET /api/sessions/active` | `session-ingest:active-sessions.read` |
| `POST /api/session/:sessionId/rename-notify` | `session-ingest:session-rename.notify` |
| `POST /api/workspaces/notify` | `session-ingest:workspace-updates.notify` |

Production Web holds these grants; staging does not. After verifying the broker rollout, deploy
Session Ingest with `SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT=legacy-and-sts` before selecting
an STS sender. The active-sessions and workspace notification senders use
`SESSION_INGEST_WEB_ROUTES_SENDER_AUTH=sts`. Deploy the workspace scope grant before or with Web
when that sender uses STS. Without the grant, tab writes still work but other browsers do not
receive the live update.

For workspace notifications, `legacy-only` accepts the user assertion alone. `legacy-and-sts`
also accepts the exact Web workload proof alongside that assertion. `sts-only` requires both.
Every mode checks the user's ownership and tenant access for the entire batch before delivery.
The receiver has no single-workspace notification route.
Scoped rename has independent switches: the receiver requires
`SESSION_INGEST_UTS_RENAME_NOTIFY=legacy-and-uts` and UTS user admission, and Web requires both
`SESSION_INGEST_RENAME_SENDER_AUTH=sts` and `SESSION_INGEST_RENAME_NOTIFY_TOKEN_ISSUER=uts`.
The scoped rename user bearer must authorize the target session; the service token cannot substitute
for it. Keep the existing legacy arm during receiver rollout.

To roll back, restore the previous Web sender and user issuer settings before restoring
`SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT=legacy-only`. If scoped rename was enabled, restore its
previous receiver setting as well.

## Cloud Agent Next caller credentials

`SESSION_INGEST_CALLER_ACCEPT` controls only `/internal/cloud-agent/v1/*` and
`/internal/session/:sessionId/export`. Unset, empty or `legacy-only` keeps the internal secret
check. `legacy-and-binding` also accepts `props: { caller: 'cloud-agent-next' }` on the service
binding, and `binding-only` requires those props. Scoped session routes still require the user JWT.
When binding admission is enabled, the caller is checked before the JWT lookup.

Set the receiver to `legacy-and-binding` before setting `SESSION_INGEST_CALLER_AUTH=binding` on
Cloud Agent Next. After the legacy drain, the receiver can move to `binding-only`. Roll back by
restoring `legacy-and-binding` first if necessary, then unsetting the sender switch.

`SESSION_INGEST_RPC_CALLER_ACCEPT` is separate: unset, empty or `open` preserves tokenless RPC;
`binding-only` requires the same caller props on every RPC method. Restore `open` to roll it back.

## Session export (authenticated)

Use a Kilo user JWT to fetch session data by `session_id`:

```http
GET /api/session/:sessionId/export
Authorization: Bearer <user-jwt>
```

Returns the session ingest payload from the SessionIngestDO for that user.
