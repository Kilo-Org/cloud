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

## Local NEXTAUTH_SECRET

This worker validates Kilo user JWTs in `src/middleware/kilo-jwt-auth.ts` using the `NEXTAUTH_SECRET`
Secrets Store binding.

## Session share signing secret

Production uses STS for signing and verifying share tokens (`SECRETS_SOURCE: "sts"`). With
`SECRETS_COMPARE_ENABLED: "true"`, the first successfully signed or verified token per isolate
registers a background comparison of `SESSION_SHARE_JWT_SECRET` against the other source. The check
reports `match`, `mismatch`, or `unproven` in `session_ingest_secrets_compare` without logging a
token, secret value, or digest. It does not compare the shared authentication secrets.

Production disables comparison (`SECRETS_COMPARE_ENABLED: "false"`). The Secrets Store is retained
only for rollback to `SECRETS_SOURCE: "secrets-store"`. Staging remains closed and has neither source bound.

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
verified workload. Only this route admits STS, so an `sts` row is always this route. A refusal logs
`session_access_invalidate_sts_refused` with the status and rule. Neither carries a credential.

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

For local development, Wrangler uses a local Secrets Store (no `--remote`). You can set the local
secret value to match either `.env.development` or `.env.production`.

Note: Passing `--value` will put the secret in your shell history. If that matters, omit `--value`
and use Wrangler's interactive prompt instead.

### Set LOCAL secret to dev value

```bash
STORE_ID=342a86d9e3a94da698e82d0c6e2a36f0
SECRET=$(pnpm -s exec dotenvx get NEXTAUTH_SECRET -f .env.development --format shell | sed -E 's/^NEXTAUTH_SECRET=//')
pnpm -s -C cloudflare-session-ingest exec wrangler secrets-store secret create \
  "$STORE_ID" \
  --name NEXTAUTH_SECRET_PROD \
  --scopes workers \
  --value "$SECRET"
```

### Set LOCAL secret to prod value

```bash
STORE_ID=342a86d9e3a94da698e82d0c6e2a36f0
SECRET=$(pnpm -s exec dotenvx get NEXTAUTH_SECRET -f .env.production --format shell | sed -E 's/^NEXTAUTH_SECRET=//')
pnpm -s -C cloudflare-session-ingest exec wrangler secrets-store secret create \
  "$STORE_ID" \
  --name NEXTAUTH_SECRET_PROD \
  --scopes workers \
  --value "$SECRET"
```

### Verify the LOCAL secret

```bash
STORE_ID=342a86d9e3a94da698e82d0c6e2a36f0
pnpm -s -C cloudflare-session-ingest exec wrangler secrets-store secret list "$STORE_ID"
```
