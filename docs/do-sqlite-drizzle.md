# Drizzle ORM + Durable Object SQLite Migration Workflow

## Scope

Drizzle (`drizzle-orm/durable-sqlite`) with generated migrations is the default convention for new Durable Object SQLite schemas and migrations. New Durable Object SQLite queries should use Drizzle's query-builder API.

Raw `ctx.storage.sql.exec` is also permitted and is used by active services that manage SQL directly. Existing services that manage SQL directly with `ctx.storage.sql.exec` are exempt from the Drizzle requirement in `services/AGENTS.md` and should follow their established persistence pattern and nearer `AGENTS.md`.

## Schema location

The `schema` field of each Drizzle config is authoritative for where a worker's schema lives. Each schema uses `sqliteTable` from `drizzle-orm/sqlite-core`.

`src/db/sqlite-schema.ts` is common for single-database workers, but it is not universal. Other real layouts include:

- `src/db/<name>-schema.ts` (for example `kilo-chat` and `sts`)
- `src/db/<name>-sqlite-schema.ts` (for example `session-sync`)
- `src/<owner>/sqlite-schema.ts` (for example `cloud-agent-next`, `internal-read-proxy`, and `o11y` signals)

## Configuration

Drizzle config files sit at the worker root and configure `drizzle-kit` with `dialect: 'sqlite'` and `driver: 'durable-sqlite'`. This tells drizzle-kit to generate migration SQL compatible with DO-embedded SQLite.

Config file names are not uniform: use `drizzle.config.ts`, `drizzle.<name>.config.ts`, or `drizzle-<name>.config.ts`. The output directory is whatever the config's `out` field sets, for example:

- `drizzle/`
- `drizzle-<name>/` (for example `session-sync`)
- `drizzle.<name>/` (for example `sts` and `internal-read-proxy`)
- `drizzle/<name>/` (for example `kilo-chat`)
- a `drizzle/` directory beside the schema (for example `cloud-agent-next` and `o11y` signals)

## Adding a migration

1. Edit the schema for the owning Durable Object.
2. From the worker directory, run:
   ```
   pnpm drizzle-kit generate
   ```
   When the target config is not `drizzle.config.ts`, pass it explicitly, for example:
   ```
   pnpm drizzle-kit generate --config drizzle.sandbox.config.ts
   ```
3. Commit the three generated/updated artifacts from that config's `out` directory:
   - The new `.sql` file
   - The updated `migrations.js` (barrel file)
   - The updated `meta/` files

## How migrations run

In each Durable Object constructor, `blockConcurrencyWhile` calls:

```ts
migrate(db, migrations);
```

This checks the `__drizzle_migrations` table in the DO's SQLite database and applies any pending SQL files in order. No migration runs twice; the table tracks what has already been applied.

## Important caveat

Each Durable Object instance has its own isolated SQLite database. Migrations apply **per-instance on first access after deploy** -- there is no centralized "run migrations" step. A migration only executes when a request routes to that specific DO instance for the first time post-deploy.

## Workers using this pattern

| Worker | Description | Configs |
|---|---|---|
| `ai-attribution` | AI code attribution | `drizzle.config.ts` |
| `cloud-agent-next` | Agent orchestration | `drizzle.{sandbox,session,stream-ticket-nonce,environment-build}.config.ts` |
| `internal-read-proxy` | Internal read proxy | `drizzle.{audit,token-ledger}.config.ts` |
| `kilo-chat` | Chat persistence | `drizzle-{conversation,membership,sandbox-status}.config.ts` |
| `kilo-mcp` | MCP data | `drizzle.config.ts` |
| `kiloclaw` | KiloClaw data | `drizzle.config.ts` |
| `o11y` | Observability | `drizzle.config.ts` and `drizzle.signals.config.ts` |
| `scim-sync` | SCIM sync | `drizzle.config.ts` |
| `session-ingest` | Session ingestion | `drizzle.config.ts` |
| `session-sync` | Session synchronization | `drizzle.config.ts` and `drizzle.{presence,relay,tenant}.config.ts` |
| `sts` | Token service | `drizzle.{signer,token-signer,refresher,github-app-token,denial,deploy-token,db-migration-lease,bundle}.config.ts` |
| `webhook-agent-ingest` | Webhook agent ingestion | `drizzle.config.ts` |
