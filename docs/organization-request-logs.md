# Organization request logs

The Requests tab shows up to 100 matching gateway requests in the hour ending
at the selected start time. Results are newest first. With no start time
selected, each fetch uses the current time.

User, model prefix, project ID, Auto model, task type and subtask filters
can be combined. Enter the stored project ID as displayed on the request.
The match preserves case, whitespace and punctuation. Clear the field to
include all projects, including requests with no project ID. The project ID
filter applies in the current view and clears on reload.

The Auto model filter uses the recorded Auto Efficient or Auto Frontier
selection. Task type and subtask use the labels recorded on the request.
Requests with older or missing metadata remain visible until a filter
requires a value they lack. Each result includes its recorded project ID
and billed cost.

## Local verification

Use the worktree's [local test database](../DEVELOPMENT.md#4-prepare-the-database)
after applying the routing metadata migration.

```sh
pnpm --filter web test --runInBand --runTestsByPath \
  src/routers/organizations/organization-request-logs-router.test.ts \
  src/components/organizations/request-logs/RequestLogsPage.test.ts \
  src/lib/trpc/client.test.ts
pnpm --filter kilo-mcp test src/call.test.ts
```

For a UI check, open the Requests tab as an organization owner, admin or
billing manager. Combine filters, switch to Enkrypt if available, then return
and clear the project ID. Check that the remaining filters still apply. Use
an ordinary member account to verify that request logs are unavailable.
