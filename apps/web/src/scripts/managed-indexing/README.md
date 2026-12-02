# Managed indexing smoke test

Use this command only with an isolated local Web app, index, and UTS issuer. Do not run the collection setup script against production. Set `NEXT_PUBLIC_BASE_URL` to the local Web origin, enable managed indexing there, and admit UTS on its kilo-api routes (`KILO_API_BEARER_ACCEPT=legacy-and-uts`; `uts-only` also works once the legacy clients are gone).

Use one synthetic account with a live UTS browser session. Supply the following short-lived tokens from that session in the process environment. Keep them out of shell history and logs.

| Variable | UTS scope |
|---|---|
| `INDEXING_FIXTURE_ENABLED_TOKEN` | `kilo-api:indexing.enabled` |
| `INDEXING_FIXTURE_MANIFEST_TOKEN` | `kilo-api:indexing.manifest` |
| `INDEXING_FIXTURE_SEARCH_TOKEN` | `kilo-api:indexing.search` |
| `INDEXING_FIXTURE_UPSERT_TOKEN` | `kilo-api:indexing.upsert` |
| `INDEXING_FIXTURE_DELETE_TOKEN` | `kilo-api:indexing.delete` |

For an organization test, all tokens must name the same test organization. For a personal test, use `personal` with tokens that do not name an organization. The script refuses a remote issuer or Web origin and does not mint a legacy credential.

```sh
pnpm script:run managed-indexing test personal fixture-project ./path/to/local-fixture
```

The command probes `enabled`, indexes the TypeScript files in the fixture directory, checks the manifest, runs the sample searches and deletes the indexed files. Keep the fixture small enough to finish before its tokens expire.
