# CI and required checks

The `main-tests` ruleset (id 12440145) requires these status checks on `main`,
each pinned to the GitHub Actions app (integration id 15368). The table is the
required set after the ruleset edit that follows this rename: until that edit
lands, the ruleset still lists the old eight contexts, and the three mobile rows
below are published but not yet required.

| Context | Published by |
|---|---|
| `test` | `ci.yml` job `test` |
| `build` | `ci.yml` job `build` |
| `typecheck` | `ci.yml` job `typecheck` |
| `format-check` | `ci.yml` job `format-check` |
| `lint` | `ci.yml` job `lint` |
| `catalog (PR)` | `kilo-mcp-catalog.yml` job `catalog (PR)` |
| `i18n-leftover` | `kilo-app-ci.yml` job `i18n-leftover` |
| `check-unused` | `kilo-app-ci.yml` job `check-unused` |
| `mobile-typecheck` | `kilo-app-ci.yml` job `mobile-typecheck` |
| `mobile-lint` | `kilo-app-ci.yml` job `mobile-lint` |
| `mobile-test-result` | `kilo-app-ci.yml` job `mobile-test-result` |

The three mobile checks must stay in the required list. `ci.yml` deliberately
excludes `apps/mobile`: `scripts/affected-workspaces.mjs` keeps it out of the
rest-lint group and the workspace-test matrix has no `apps/mobile` row. Without
the mobile checks a mobile-only pull request could satisfy `lint`, `typecheck`
and `test` with those skipped rows, run the mobile suite nowhere in the
required gate, and fail only later in the merge queue.

## Check names must be unique across workflows

GitHub matches a required context by name and app, not by workflow. If two
workflows publish the same check name, either workflow's passing run satisfies
the requirement, so one workflow's failure can be masked by the other's pass.
That happened when `ci.yml` and `kilo-app-ci.yml` both published `test`,
`typecheck` and `lint`: the mobile workflow's pass satisfied the ruleset while
the main CI's check failed.

Rules:

- A required context must have exactly one publisher per workflow name: one
  workflow publishes it, and no other workflow may reuse that name.
- A job's check name is its `name:` value, or its job id when no name is set.
  Both live in the workflow file, so a rename is complete only when every
  `needs:` and `needs.<id>` reference moves with it.
- The mobile workflow (`kilo-app-ci.yml`) prefixes every job that mirrors a
  context `ci.yml` publishes with `mobile-`: `mobile-typecheck`, `mobile-lint`
  and `mobile-test-result` (the mobile Vitest aggregator). Its 24 shard jobs
  are already unique as `mobile-test (1/24)` and so on.
- `i18n-leftover` and `check-unused` keep their unprefixed names because
  `kilo-app-ci.yml` is their only publisher. Renaming them would make those
  required contexts unsatisfiable until the ruleset or `ci.yml` gains an
  equivalent, so change both together.
- Workflows that publish checks but do not run on `pull_request` or `merge_group`
  (for example `explorer-ios-release.yml` job `build`) never satisfy the
  ruleset on a PR, so they are excluded from the uniqueness comparison.
- `kilo-app-ci.yml` is the exception: in this repository it has no
  `pull_request` or `merge_group` trigger because native KWF CI owns those runs,
  and the workflow stays callable via `workflow_dispatch` and `workflow_call`.
  Its job names still count as required-context publishers in the uniqueness
  comparison.

`scripts/typecheck-ci.test.mjs` pins this: it derives every publishing workflow
from the required context list above, asserts each context has exactly one
publisher, asserts every `mobile-`-prefixed required context belongs to
`kilo-app-ci.yml`, and asserts the mobile workflow has no bare `test`,
`typecheck` or `lint` job.

## Merge group diff base

`merge_group` change detection is cumulative over the queue. The diff base is
the merge base of the group head and the current tip of the target branch
taken from `github.event.merge_group.base_ref`; `scripts/ci/resolve-base-sha.mjs`
fetches both and returns it. `github.event.merge_group.base_sha` is only the
previous queue entry's group commit, so diffing from it would skip the paths
selected by earlier entries, and under a HEADGREEN queue a later entry could
merge without re-running those checks.

The resolved base is never newer than the event base, and an event base equal
to the result is accepted. When the base cannot be resolved (invalid ref,
failed fetch, HEAD already on the target, or an event base that is neither the
candidate nor a descendant of it), the resolver returns empty and every
consumer treats empty as "run the full set": `ci.yml` path filters select
everything, `scripts/changed-workspaces.sh` selects every workspace with tests
from the `BASE_SHA` the step passes, mobile detection runs its full suite, and
the extension workspace matrix selects every workspace while its e2e output
fails closed (its explicit path filter does not itself select everything).
Secret scanning is not a merge-group consumer: `trufflehog.yml` triggers only
on `pull_request` and `schedule`, with no full-history merge-group fallback.
No workflow disables the resolver's default `blob:none` fetch filter with
`MERGE_GROUP_FETCH_FILTER=`.

An entry's selection is not guaranteed to be a superset of an earlier entry's.
Related web-test mode ignores a neutral file unless it matches the
`kilocode_backend` path filter (`selectsWebTestsAlone`), which is only one of the
three triggers of the web-test job (the path filter, `affected.packages`
containing `web`, and `web_test_from_test_only`). A neutral file that starts web
tests alone through the detector (for example
`.github/actions/pnpm-store/action.yml`, `scripts/affected-workspaces.mjs`,
`dev/discord-gateway-cron.ts`, or `scripts/spend-writer-audit.mjs`) is
therefore still ignored beside a web source file, so a later entry can run fewer
web shards than an earlier one; the one web Jest suite that reads one of these
scripts (`apps/web/src/lib/spend-writer-audit.test.ts`) is in the guard list. A
neutral file that alone matches the filter keeps full mode beside a web source,
and neutral files outside the filter stay related with the file-reading guard
suites in `web_test_files`. Graph-verified web-disjoint workspaces remain
ignored, but `apps/web/src/routers/trpc-parity-manifest.test.ts` reads
`services/*/src` and `services/*/wrangler.jsonc`; that suite is in the guard
list, so every narrowed web run includes it. `services/*/wrangler.jsonc` is in
the web-test gate filter; `services/*/src` is not, and a service source change
starts web tests only when the path filter or the affected-workspace detector
selects `web`. The gap is real for `services/auto-routing`, `services/event-service`,
`services/kilo-chat`, `services/kilo-mcp`, `services/kiloclaw`,
`services/notifications`, `services/session-sync` and
`services/webhook-agent-ingest`: a non-test change under the `src` directory of
one of these services starts no web run. Other directories of a service can
still select `web` through the detector; for example a web source file imports
`services/kiloclaw/controller/src/openclaw-import`.
The gate filter itself lists `services/session-ingest/**`; the detector selects
`web` for `services/ai-attribution` sources and for most, not all, of the
`services/cloud-agent-next` sources, so the rest of those belong to the same gap.
The wiring filter lists `apps/web/jest.config.ts`, so a change to the Jest
configuration alone runs the list test. The
list test covers the `dependencies['**']` list of `apps/web/jest.config.ts`,
every positive `testMatch` entry that points outside `apps/web`, and every `**/`
pattern under every `roots` directory outside `apps/web` for its direct
`<root>/...` form and every tracked test file today. The non-empty
leading-directory form under `apps/ai-gateway` (`apps/ai-gateway/<dir>/src/...`)
has no filter coverage, but `git ls-files` finds no tracked test file in that
form, so the guard asserts the tracked-file truth and the filter is not widened.
It does not cover files a suite reads at runtime; the `dev/local` test entries
selected only when a local Jest run carries a `/dev/local/` argv path are an
explicit exception. The outside-`apps/web` suites that another CI
job already runs (`tools/oxlint/credentialed-fetch/test/*.test.ts` and
`dev/seed/lib/coding-plan-fingerprint.test.ts` in `test-scripts`, and
`apps/ai-gateway/vercel.test.mjs` in `build-ai-gateway`) are not in the web Jest
config. The cloud-agent-next targeted mode similarly runs only the named leaf
test files beside files in its graph-verified disjoint workspaces; any other
file fails closed to the full mode. Narrow test modes do not combine, so a
one-component web entry followed by a `services/cloud-agent-next` entry runs
all web shards.

## Aggregators

`test` in `ci.yml` is the main CI fan-in. It needs every job whose failure would
otherwise only skip another required check, and it fails when any of them
fails or is cancelled. A skipped job satisfies a required check, so an
unrelated change passes the gate while the work stays skipped.

`mobile-test-result` in `kilo-app-ci.yml` is the mobile fan-in and follows the
same rule for its shards and producers. It is required as well: `ci.yml` has no
`apps/mobile` rows, so the mobile suite is the only gate for that app.

## Adding or renaming a required check

1. Change the workflow and every reference in it, plus the wiring test and this
   document, in one pull request.
2. Update the `main-tests` ruleset (12440145) in a separate step: rulesets live
   outside the repository. Because GitHub matches by name, the ruleset must
   name the new context before the old context stops being reported, or PRs
   stay blocked on an expected check. The mobile context rename in this change
   is followed by a separate ruleset edit that adds `mobile-typecheck`,
   `mobile-lint` and `mobile-test-result` to the required list; the old `test`,
   `typecheck` and `lint` contexts stay, now supplied only by `ci.yml`.
