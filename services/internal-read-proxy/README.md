# Internal Read Proxy (`services/internal-read-proxy`)

Standalone Cloudflare Worker giving eligible Kilo admins and their agents short-lived, scoped,
audited read-only access to internal systems: the application PostgreSQL read replica (`db`),
then Axiom, Sentry, R2, and Analytics Engine through read-only upstream credentials.

## Services

- **Known vs enabled:** `INTERNAL_READ_PROXY_KNOWN_SERVICES` (`packages/sts-contracts`) lists every
  service the token format, ledgers, audit streams (`ledger:<service>`), and revocation know.
  `INTERNAL_READ_PROXY_SERVICES` lists the enabled ones: only those mint tokens (others answer
  `403 forbidden: service_not_enabled`) and serve data-plane routes. Today only `db` is enabled.
  Each upstream service (`axiom`, `sentry`, `r2`, `analytics-engine`) ships in its own follow-up
  change that adds its route, wires its `readProxySecret` call and CLI command, and enables it;
  until then nothing in this Worker reads the `IRP_*` secrets.
- **One ledger per service:** each service has its own `TokenLedgerDO` (`<env>:ledger:<service>`),
  bound to its own audit stream; a call naming another service fails instead of crossing streams.
  Listing and revoke-all without a `service`, revoke by `tokenId`, demotion revocation, and the
  UTS feed sweep cover every known service, so disabling a service never strands a live token.
- **Routes:** `src/routes.ts` maps each data-plane path to its service, operation, body schema,
  audit metadata, and backend. A request must carry a `kilo_irp_<service>_` token of the route's
  service. Follow-up service PRs will read their upstream credentials (`IRP_*`, granted by
  `services/sts/policy/internal-read-proxy.yaml`) through `readProxySecret` and answer
  `503 not_configured` when a secret is missing.
- **CLI:** `scripts/kilo-read.mjs` reads `KILO_READ_<SERVICE>_TOKEN` (`KILO_READ_TOKEN` still serves
  `db`) or the token saved by `kilo-read login --service <service>`, and refuses a token of another
  service. Follow-up service PRs will add `scripts/kilo-read/<service>.mjs` modules and spread them
  into `COMMANDS`.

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
