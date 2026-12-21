# Organization request log details

`organizations.requestLogs.getDetails` reads a usage record by organization ID
and usage ID. The existing billing-access policy applies, including inherited
access. A caller with access to the requested organization receives
`NOT_FOUND` for a missing record or a usage ID belonging to another
organization.

- `request.auto_routing` contains the recorded Auto decision. It includes the
  task and subtask, classifier attributes, decision source and outcome, switch
  status and reason, router pick and benchmark table version, and fresh-pick
  mode, source, override, model and variant where recorded. Closed codes appear
  as named values. The router's pick can differ from `request.model`, the
  served model.
- `request.reasoning_setting` is the setting sent on the request (for
  example, `effort:high`). It can differ from the chosen variant.
- `request.parent_session_id` is the recorded parent session ID on Auto or
  direct-model usage.

Each missing or unknown field is `null`. Blank text counts as unknown and
other text is returned as stored. When no Auto decision fields are known,
`request.auto_routing` is `null`. A sticky decision can carry labels
with no classifier attributes, and `model_switched: false` means the router
kept its previous pick. The existing `metadata` field still reports archived
provider-selection and guardrail data independently. The details response can
include a recorded decision when that archive is unavailable.

Apply the routing metadata migration from the usage storage change before
releasing the reader. Earlier usage records need no backfill.

## Local QA

After setting up an isolated worktree and its local environment, run
`KILO_PORT_OFFSET=auto pnpm test:db` to prepare PostgreSQL. Verify the
request-log router against that local database.

```sh
pnpm --filter web test --runInBand --runTestsByPath src/routers/organizations/organization-request-logs-router.test.ts
```

The details cases exercise recorded Auto and direct-model usage, legacy rows,
partial or unknown routing data, missing requests, and organization access.
