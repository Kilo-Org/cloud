# Internal Read Proxy (`services/internal-read-proxy`)

Standalone Cloudflare Worker giving eligible Kilo admins and their agents short-lived, scoped,
audited read-only access to internal systems (starting with the application PostgreSQL read
replica, extensible to Axiom, PostHog, and datalake adapters).

## Security model

- **Isolation:** Separate Worker (`internal-read-proxy.kiloapps.io`) with EU-jurisdiction Durable
  Objects and `observability.traces.enabled: false`. Holds no primary read-write database, billing,
  or `apps/web` runtime secrets.
- **Token custody:** `TokenLedgerDO` stores SHA-256 digests of `kilo_irp_<service>_<43 base64url>`
  tokens (never plaintext). TTL choices: 1d / 7d (default) / 30d (max). Cap: 2 active tokens per
  admin per service. Rate limit: 60 requests/min per token.
- **Dual-auth management:** Mint, list, and revoke require both `web`'s STS workload token
  (`internal-read-proxy:tokens.manage`) and the admin's live UTS staff token
  (`internal-read-proxy:staff.manage`, verified via `UTS_FEED` `feed: 'refresh'` with fresh
  WebAuthn passkey step-up <= 10 minutes).
- **Live query authorization:** Every query verifies the token digest + rate limit in
  `TokenLedgerDO`, refreshes the signed `UTS_FEED` (`checkUtsPatRecord` to catch blocked accounts
  without breaking 7-day tokens on browser sign-out), and verifies live admin eligibility and
  `permissionGeneration` via `web`'s STS-authenticated reverse callback.
- **Database guardrails:** Connects through a caching-disabled Hyperdrive binding
  (`caching.disabled: true`, `origin_connection_limit: 5`, `supabase-ca`, `verify-full`) using the
  least-privilege `kilocode_internal_read_proxy` role (`services/sts/sql/setup-internal-read-proxy.sql`).
  Every query runs inside `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` (default
  15s, max 30s) + `SET LOCAL lock_timeout = '5s'` using Postgres extended-protocol cursor execution
  (`DECLARE ... NO SCROLL CURSOR` + `FETCH <maxRows + 1>`) with a 1,000-row cap, 2 MB UTF-8
  response cap, and `ROLLBACK` in `finally`.
- **Audit trail:** Fail-closed audit appends in `TokenLedgerDO` (mint/revoke/demotion) and sharded
  `AuditDO` (`0..3`, pre-execution admission + post-execution outcome) relayed through dedicated
  queue `kilo-audit-internal-read-proxy` -> `services/audit-relay` -> EU R2 + Axiom `kilo-audit`.
  Logs `sqlSha256`, `sqlLength`, and literal-redacted `sqlPreview` (<= 512 chars), never raw
  tokens or result rows.
