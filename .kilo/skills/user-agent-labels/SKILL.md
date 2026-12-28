---
name: user-agent-labels
description: Refreshes the readable user-agent labels shown in request logs (`getUserAgentName` in apps/web/src/lib/user-agent.ts) from recent production traffic. Use when asked to update, refresh, or improve user-agent detection, names, or labels, or when request logs show unhelpful user-agent names.
---

# User-agent labels

`getUserAgentName` in `apps/web/src/lib/user-agent.ts` turns the stored
`User-Agent` header into a versionless label for the request-log details pane.
It parses only top-level product tokens, never comments or URLs, and applies
these rules in order:

1. Known apps (`appNames` and `appName`), anywhere in the agent.
2. Browsers, plus the app token of an Electron agent.
3. An unrecognized leading product, so a custom app is not hidden behind its
   embedded SDK or HTTP client.
4. Known SDKs and frameworks (`sdkName`), then HTTP clients and runtimes
   (`clientNames`).
5. A readable fallback from the first product (`fallbackName`); `wordNames` fixes
   casing and rejoins camel-case splits such as `Open AI` into `OpenAI`.

## Refresh workflow

1. Export recent agents read-only with the Supabase CLI. Work in a unique
   directory under the temporary directory, never in the repository:

   ```bash
   mkdir -p "${TMPDIR:-/tmp}/kilo2"
   dir=$(mktemp -d "${TMPDIR:-/tmp}/kilo2/ua-refresh.XXXX")
   cat > "$dir/query.sql" <<'SQL'
   WITH counts AS (
     SELECT m.http_user_agent_id, COUNT(*) AS request_count
     FROM microdollar_usage_metadata AS m
     WHERE m.created_at >= NOW() - INTERVAL '1 hour'
       AND m.created_at < NOW()
     GROUP BY m.http_user_agent_id
   )
   SELECT ua.http_user_agent, c.request_count
   FROM counts AS c
   JOIN http_user_agent AS ua ON ua.http_user_agent_id = c.http_user_agent_id
   ORDER BY c.request_count DESC
   LIMIT 2000;
   SQL
   supabase projects list   # find the ref of kilocode-backend-production
   supabase db query --remote=<replica-url-or-project-ref> --read-only \
     -f "$dir/query.sql" --output-format json > "$dir/export.json"
   ```

   `microdollar_usage_metadata` has one row per request, and `--read-only`
   rejects `SET statement_timeout`, so the time window is the only bound on the
   scan. Prefer a read-replica connection URL. Against the primary (the project
   ref), keep the window at 1 hour, which uses the `created_at` index and already
   covers the common agents; widen it to 24 hours only on a replica.

2. Save a baseline copy of the classifier before editing:
   `cp apps/web/src/lib/user-agent.ts "$dir/baseline.ts"`.
3. Summarize labels by traffic, with up to three examples each:
   `node .kilo/skills/user-agent-labels/report.ts "$dir/export.json"`. Node's
   type stripping runs the script; its `MODULE_TYPELESS_PACKAGE_JSON` warning on
   stderr is harmless. Write the output to `$dir/report.txt` and read it there.
4. Look for high-traffic or widespread problems rather than one-off agents:
   - Labels named after a compatibility token, runtime, or HTTP client while a
     more specific product is present.
   - Generic labels that hide many distinct clients, such as `Electron` or
     `Mozilla`.
   - SDKs whose agent format varies by version, language, or minification.
   - Incorrect casing of public product names, such as a camel-case split
     (`MiniMaxCode`) or a dotted name (`Next.js`).
   - Browser-engine tokens such as `Mobile` that surface as labels.
5. Before adding a product name, confirm its public spelling from the product's
   own site or repository. Prefer general rules (prefixes, agent formats) over
   one-off aliases, and keep exact-match aliases exact.
6. Re-run the report with the baseline as the second argument, which appends
   every label change weighted by requests:
   `node .kilo/skills/user-agent-labels/report.ts "$dir/export.json" "$dir/baseline.ts"`.
   Check that each change is an improvement.
7. Add synthetic, version-varied cases to `apps/web/src/lib/user-agent.test.ts`
   and run it with `pnpm --filter web exec jest src/lib/user-agent.test.ts`
   (requires the test database; see the `repository-verification` skill).

## Privacy

Raw agents can identify customers: they include private tool names, hostnames,
project refs, device models, and URLs. The repository is public.

- Never commit the export or the report, or paste them into PRs or commits.
- Use synthetic fixtures such as `ExampleApp/1.0` or `example-gateway/1.0`; do not
  copy private client names from the export. Public products may appear by name.
- Describe changes in PRs by rule and public product, without request counts.
