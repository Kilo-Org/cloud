# Auto routing analytics

`autoRoutingAnalytics` is a tRPC router for the usage of Auto routing broken down by task and subtask. Its usage procedures are published to the MCP catalog with the other non-admin procedures, and it is not in OpenAPI. `getTurnComparison` is web tRPC only and excluded from the MCP catalog. The general `usageAnalytics` API stays task-agnostic.

## Task-label requirements

Reads with task labels rely on the routing rollup keeping deleted users' `user_numeric_id`, as `usage_hourly` does. Routing hours built before that change have a NULL user for deleted users, under a matching marker, so in labelled hours organization-wide reads and user filters drop that usage and the totals no longer match Usage reads. Rebuild those hours before using task labels.

## Procedures

`getSummary`, `getTimeseries`, `getBreakdown` and `getTable` take the same filters as `usageAnalytics` (`UsageAnalyticsFiltersSchema`). `getTimeseries`, `getBreakdown` and `getTable` also take task and subtask filters (`AutoRoutingFiltersSchema`), and return the same shapes as their `usageAnalytics` counterparts, plus `taskLabelsAvailableSince` when the read uses task labels and the lookup succeeds (see [Data availability](#data-availability)). `getSummary` takes no task filters, strips their keys like `usageAnalytics` inputs, and does not return `taskLabelsAvailableSince`. They are authorized by the same rule: organization-wide and multi-organization reads need an owner, admin or billing manager role, a member's organization read covers only their own usage, and personal reads cover only the caller. They use the `kilo-api:billing.read` UTS scope.

Besides the Usage dimensions, `taskType` and `subtaskType` can be used as `getTimeseries.splitBy`, `getBreakdown.dimension` and in `getTable.groupBy`, which takes up to three dimensions. The `organization` dimension is available in breakdowns only. A breakdown returns 100 rows by default, which covers every subtask label and `unknown`.

`getSummary` returns usage totals and a `usageSelection` breakdown. The totals equal `usageAnalytics.getSummary` for the same filters. The response omits the separate bot, free request and BYOK request counts. Each selection reports cost, requests and errors. Auto, manual and unknown also report distinct users.

| Selection | Usage |
|---|---|
| `classifier` | Charges of the Auto routing classifier (`auto-routing/classifier`), whatever their alias |
| `auto` | Saved alias `kilo-auto/efficient` or `kilo-auto/frontier` |
| `manual` | An estimate of direct requests to the gateway |
| `unknown` | All remaining usage, including unresolved aliases, custom pools and Balanced |

Rules apply in order. Balanced (`kilo-auto/balanced`) counts as Efficient for savings and as unknown here.

The [Manual estimate](../usage-analytics/manual-selection.ts) requires a missing or blank alias and a nonempty requested model. It excludes benchmarks, routed requests and models the catalog identifies as non-chat on either the requested or served ID. Otherwise eligible unlisted models and FIM requests count. Before the first covered day, in sales demos or without a usable catalog, Manual candidates count as unknown.

Rollups omit API kind, so historical Edit can look like FIM. The estimate cannot establish a model picker action or identify the endpoint of each request. Estimates can change as live usage rolls up or the catalog changes. [Selection](usage-selection.ts) uses the general reader, which can combine live requests, hourly rows and current daily rows for complete UTC days. Routing verification does not switch the Summary reader. Each summary uses one [non-chat exclusion list](../usage-analytics/manual-selection-catalog.ts), even on fallback. Concurrent reports share a refresh. The list expires after 60 seconds. A refresh can use the existing stored inventories, but a failed refresh cannot reuse an expired list.

The summary groups by `GROUPING SETS ((selection), ())`. Bucket costs, requests and errors add up to the totals for either cost source. Each bucket also reports `costPerRequest` and `requestsWithoutErrors`. The `auto`, `manual` and `unknown` buckets count `distinctUsers` once per bucket over the period, including users whose only usage was embeddings or audio transcriptions. Users active in several buckets count once overall. The `classifier` bucket has no user count. Tokens and latency are totals only.

`getTurnComparison` is a web tRPC query gated by `AUTO_ROUTING_TURN_COMPARISON_ENABLED === 'true'`. When the gate is off or set to any other value, it returns `NOT_FOUND` without reading any turn rows. It takes a canonical organization ID and a half-open period `[start, end)` of at most seven days; a period of exactly seven days is accepted, while a longer period or one whose start is not before its end is rejected. The caller must be authenticated and have organization billing access (owner, admin or billing manager) for the requested organization before any turn rows are read. It returns only `display.groups`: the visible comparison groups, without internal coverage, suppression counts, competing-label totals or applied rules. It is not exposed through MCP (`mcpExcluded: true`) and has no UTS bearer scope mapping. The tRPC route marks any request or batch that includes `getTurnComparison` with `cache-control: private, no-store`, including error responses.

## Task filters

`taskTypes`, `subtaskTypes`, `excludedTaskTypes` and `excludedSubtaskTypes` take taxonomy labels and `unknown`, at most `MAX_FILTER_VALUES` each. Any other value is rejected with `BAD_REQUEST`. They work like the shared include and exclude filters: filters on different fields all apply, and any task and subtask combination is accepted, since the taxonomy has no hierarchy. `TASK_FILTER_DESCRIPTION` in [`auto-routing-analytics-schemas.ts`](../../routers/auto-routing-analytics-schemas.ts) is the published contract, including how `unknown` usage is matched and why filtered totals do not reconcile with `usageAnalytics`. `usageAnalytics` inputs strip these keys.

The enum follows the append-only taxonomy of `@kilocode/usage-contracts`, so a new label changes the published input schema, and the MCP catalog check (`dump.ts --check`) fails until the catalog is regenerated.

An include filter that does not list `unknown` leaves out hours that are not verified, stale or read live, with no clamp of the window. `taskLabelsAvailableSince`, returned with every task-filtered read unless its lookup fails, is the signal for that.

Labels are the stable taxonomy keys of `@kilocode/usage-contracts`. A missing or unrecognized code reads as `unknown`.

## Daily savings

`getDailySavings` estimates savings per UTC day, subtask and router, from the confirmed Auto answers that the savings measures count. It takes the analytics filters without `costSource`, `granularity` and `benchmarkProjects` (`DailySavingsInputSchema`), over at most 93 days, and is authorized like the other procedures, through `authorizeAndPlan`, with the `kilo-api:billing.read` UTS scope. Sales demo scopes read as empty.

The `baselines[].model` key is present only for a Kilo admin admitted by `requireStaffAuthority` (`platform_read`); for every other caller, including organization owners, admins and billing managers, it is omitted and the figures are the same. The admission needs a browser session, so token and bearer callers, including the MCP server, never see the model name, even for an admin. In production a browser admin also needs the allowed admin network and a recent passkey step-up. A refused admission hides the name instead of failing the read, and the response is built per request, so the shared baseline cache is never changed. The tRPC route sends `cache-control: private, no-store` for any request that includes `getDailySavings`, batched or not. The benchmark version, `minAccuracy` and per-subtask accuracy and cost per answer stay visible to everyone: an owner of a custom routing pool could match those figures to a model in their own pool, an accepted residual.

- [`savings-row-source.ts`](savings-row-source.ts) reads the answers and the covered hours. A covered hour is compatible with the current general build, built with the measures (`AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION`) and at or after `dataAvailableSince`, the later of the savings start and routing coverage. The window ends at the built end, so today counts its settled hours. `savingsRead` reads the answers and the coverage in one statement, so both see the same verified hours even while an hour enters or leaves verification; only a scope that matches nothing, which reads no answers, reads its coverage on its own.
- [`savings-baseline-cache.ts`](savings-baseline-cache.ts) holds the current Efficient and Frontier baselines, from the previous 30 complete UTC days and the latest published benchmark, in an in-process cache keyed by UTC day. A read older than an hour is refreshed on demand, a failed refresh is not retried for a minute, and the previous day's baselines are never served. After a failed refresh, baselines already read that UTC day are still served, with no `baselineUnavailableReason`; only when none were read that UTC day does the read return billed figures with `baselineUnavailableReason`. Billed amounts come from historical usage, while every day of the window is estimated against the same current baselines.
- [`savings-estimate.ts`](savings-estimate.ts) computes the cells, the running cumulative figure and the not-estimated amount.
- [`savings-period.ts`](savings-period.ts) sums daily cells into a summary and cumulative series per router. With `classifierCharges` enabled, `savingsRead` reads billed classifier costs by alias in the same statement as answers and coverage. The unlabelled amount is the subset missing either a task or a subtask label. The current classifier writer omits both labels, so all charges it writes are unlabelled. `estimatePeriodSavings` uses the answer alias rule (Balanced counts as Efficient), subtracts each router's own charges once and reports other charges once as unattributed. A router's comparison figures are null when it has paid answers on covered days in the estimation period and none can be estimated. This includes unlabelled answers and answers without a matching pair. If any answers match, their totals remain available.

`DAILY_SAVINGS_DESCRIPTION` in the schemas states the caveats, and the MCP summary repeats it: one current baseline restates history, the baseline ignores scope and filters, Balanced counts as Efficient while the Auto/manual summary reports it as unknown, negatives are kept, billed cost does not reconcile with Usage totals, the per-answer baseline is rounded to whole microdollars, and uncovered hours make a day partial, or null while the cumulative figure carries over. Both reads mask upstream error text. `auto-routing-analytics-savings.test.ts` covers the estimate end to end, a day without coverage, an hour entering or leaving verification during the read, a failing read, scopes, an unavailable baseline, sales demo scopes, the admin-only baseline model and a tripwire, over `apps/web/src` and `packages/web-shared/src` only, that pins the direct callers of `getBenchmarkRoutingTable` and every savings hop up to the router, but not the consumers of the routing table cache; the router tests cover its authorization.

## Savings breakdown

`getSavingsBreakdown` splits the daily savings by agent mode or by served model (`splitBy`), per UTC day, subtask and router. It takes the daily savings input plus `splitBy` and `limit`, and is authorized the same way. It shares the daily read: `savingsRead` with a split adds the mode or the raw served `model_id` as a label to the same single statement of answers and coverage, and the daily statement is unchanged without one. [`savings-breakdown.ts`](savings-breakdown.ts) ranks the labels by billed cost on covered days, keeps the first `limit` and adds the rest up into a remainder group with a null label. The totals are estimated from the same rows, so the groups add up to them exactly within one response. A group carries only the cells where it has answers. Served models are open to every caller who can read the savings, as in Usage; the response repeats the baselines of the daily savings with the same admin-only `baselines[].model`, and the tRPC route marks it `private, no-store` too. The `getSavingsBreakdown` tests in `auto-routing-analytics-savings.test.ts` cover both splits, `unknown`, the remainder, filters, reconciliation with `getDailySavings` and the served-model labels against Usage.

## Period savings

`getSavings` reports one organization's savings for one Auto tier (`efficient`, with Balanced, or `frontier`) over a half-open window of whole UTC hours, more than 0 and at most 30 days (`SavingsInputSchema`). It takes no usage filters, so a served-model filter can never drop the classifier charges. It reads org-wide through `authorizeAndPlan`, so it needs an owner, admin or billing manager role and the `kilo-api:billing.read` UTS scope, and it has no personal variant. The window is not widened to whole days. One `savingsRead` statement with `classifierCharges` reads the answers, the coverage and the classifier charges. A scope that matches nothing never runs that statement and reads zero classifier charges, which is correct because it has no rows. `estimatePeriodSavings` turns the result into the tier's answer spend, its classifier charges and their unlabelled part, the spend without an estimate, and the answers and classifier charges without a savings alias, each reported once as unattributed. Both unattributed amounts belong to the organization and window, not to a tier, so every tier response repeats them; a caller counts them once per organization and window and never sums them across tiers. It also builds one `kilo-wide` baseline entry with totals, coverage and a cumulative daily series that starts at the window start. When the tier has paid answers and none of them could be estimated, because the lookup failed or nothing matched, every comparison figure is null and the spend counts once as not estimated; a tier without paid answers has zero totals when the window has an estimated built day and null totals otherwise. The response reuses the admin-only baseline model rule of `getDailySavings`, and the tRPC route marks it `private, no-store`. `SAVINGS_DESCRIPTION` states the caveats, and the MCP summary repeats it. The `getSavings` tests in `auto-routing-analytics-savings.test.ts` cover the cumulative series and its carry-forward, a gap day, an unavailable baseline, the classifier attribution, the model visibility, access and input validation.

## Behaviour

Task and subtask labels come from the Auto routing rollup. They are read hourly, never from daily rollups, so long ranges are slower than general usage reads. Hours whose routing rollup has not been checked against the current general usage build, and hours read live, report their usage under `unknown`. Labels for a past hour can therefore change from `unknown` to a task label, or back, when the check runs again or goes stale. Totals are unchanged unless a task filter is applied, except that usage of deleted users read from older routing hours is left out of organization-wide reads and user filters until those hours are rebuilt. For Breakdown with a limit, totalValue sums only the returned groups and may change when a group splits. Usage with a saved Auto alias that is empty or contains only spaces always has the `unknown` task and subtask labels, including classifier charges with such an alias. Include filters keep this usage only when they list `unknown`; exclude filters remove it when they list `unknown`.

The same text is in the schema descriptions of the task dimensions and in the MCP summaries.

## Data availability

A read that uses task labels, through `taskType` or `subtaskType` as `getTimeseries.splitBy`, `getBreakdown.dimension` or in `getTable.groupBy`, or through a task filter, also returns `taskLabelsAvailableSince`, including when the window holds no readable history. Other reads, and `usageAnalytics`, do not return it.

The field has three outcomes:

- An ISO hour: the earliest hour, at or after the start of general usage coverage that reads accept (`getCoverage`), whose routing marker passed the comparison against the current general build of that hour, the same check that `compatibleRoutingHourSql` applies. A stale hour, whose general build changed after the comparison, does not count, and neither does a verified hour before the coverage start, such as one before a coverage gap.
- `null`: the lookup succeeded and no such hour exists.
- Left out: the lookup failed. The read still returns its usage, unchanged, and logs the failure with its error code or name only, never its message. An authorization failure or a failure of the usage read itself still fails the read.

[`task-labels-available-since.ts`](task-labels-available-since.ts) reads the verified hours fresh, in a statement of their own, alongside the main read.

Usage before it is reported under `unknown`, except for an hour that is checked or goes stale while the read runs: the value is read in a statement of its own, so it can disagree with the labels of the read that runs alongside it. It only concerns task labels, and it is global: the hours tables have no organization or user, so every scope, window and filter gets the same value. It can move later between reads when its hour goes stale, or earlier when older hours are backfilled. It reports the start only, not the gaps after it: later hours that are not verified, and hours read live, are still `unknown`, so a window after it can be all `unknown`. Sales demo scopes read live usage only, so their usage stays `unknown`.

An early test backfill limits what the value says. If a few routing hours were built and verified long before routing hours were built regularly, for example by a trial run of the backfill command, `taskLabelsAvailableSince` reports that early hour, and most of the hours between it and regular builds read `unknown`.

The MCP summaries of the three procedures include `TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION`. The API output description also explains the rebuild requirement for deleted users.

Task-label reads use hourly rows. Without task filters, their totals before any Breakdown limit reconcile with general usage for the same scope, filters, window and cost source, subject to the [task-label requirements](#task-label-requirements) for deleted accounts. Task filters can narrow the totals.

## Task-label row source

[`task-row-source.ts`](task-row-source.ts) plugs into the Usage Analytics read path (`queryUsage` in [`read.ts`](../usage-analytics/read.ts)) as a row source, and adds `taskType` and `subtaskType` to the dimension registry. For each built hour it reads:

- general usage from `usage_hourly`, under `unknown`, leaving out the routing cohort (`isAutoRoutingUsageRollupRow`) of compatible hours;
- the labelled rows of `auto_routing_usage_hourly` for compatible hours.

`taskRowSource(filters)` builds the source for one read. Task filters add code conditions to the routing branch only. When they leave out `unknown` usage, the general and live branches, whose labels are all `unknown`, get a literal `false` condition, which the planner folds into a one-time filter so those scans are skipped. `queryUsage` calls the source on the normal read, the live savepoint and its fallback, so every attempt reads the same filters. A task-filtered read adds `_tasks` to its query label.

A row source must apply the read's conditions to every branch it returns. They carry the scope that `authorizeAndPlan` authorized, and nothing else restricts the rows. `task-row-source.test.ts` asserts that each branch carries them. Plans come only from `authorizeAndPlan`, and the dimension registry is built from literal taxonomy codes, with one `idColumn` per dimension.

An hour is compatible when its `auto_routing_usage_hourly_hours` marker has `general_usage_matches` against the current `usage_hourly_hours.built_at`. Both branches apply the read's scope and dimension conditions and evaluate the same hour check, so each hour's usage is counted from exactly one source. Live hours read the general live rows with NULL labels.

The routing rollup keeps a deleted user's `user_numeric_id`, as `usage_hourly` does, so user scopes, filters and groupings behave like Usage reads. Routing hours built before that change must be rebuilt.

## Tests

`auto-routing-analytics-router.test.ts` covers the parity gate, fallback attribution, anonymous and deleted users, scopes and access, limits and cross-dimension groupings. Its deleted-user tests write deleted users' `user_numeric_id` into both rollups directly. Its task filter tests cover include and exclude lists, a listed `unknown`, grouping and model filters, and that `usageAnalytics` ignores the keys. `auto-routing-analytics-sources.test.ts` reconciles live, mixed and daily windows with the Usage totals, and checks that an include filter leaves out live usage unless `unknown` is listed. `task-labels-available-since.test.ts` covers verified, stale and never verified hours and verified hours before the coverage start, and `auto-routing-analytics-summary.test.ts` checks that the MCP summaries and filter descriptions carry the published text.

## Turn grouping core

[`turn-grouping.ts`](turn-grouping.ts) groups closed turns by selection and task type for one organization and period. It is pure: it reads no database and is not exposed by any procedure. Callers pass closed turns, usage attempts, per-request label attempts and request labels. Usage is labelled per request first (Auto requests from their routing decision, manual requests through the label attempt of their usage id and user), then matched to a turn by user, session and the turn's starting or continuation message id. Each usage row counts once, so each distinct billed retry and failure counts once, and a turn counts once however many attempts it has. Classifier charges and unmatched usage are reported apart from turn cost. A turn's selection needs one saved selection on all its billed attempts (on its answer attempts only, under the `reportSeparately` error rule) and an agreeing client Auto flag; otherwise it is `unknown`, with the reason in coverage. Tier sets and model switches have no rule: they stay `unknown` with the evidence counted. The core makes no causal claim.

The result is internal and not for display: it has every group, however small, the competing-label totals of each selection (`competingLabelsBySelection`), and coverage. Each group also has its distinct users (`distinctUsers`) when the caller sets `countDistinctUsers`; otherwise users are not counted. Group sizes have no minimum here; [Turn comparison](#turn-comparison) applies it.

Which manual models are compared with the Auto tiers is decided by the caller, which passes the usage to compare: the eligibility of manual models (design D8) is still open, and the core groups every manual model together.

Policy choices are explicit rules (`TurnGroupingRules`). Missing rules take `DEFAULT_TURN_GROUPING_RULES`, and the result returns the rules it applied:

| Rule | Default | Alternative |
|---|---|---|
| `competingLabels` | `firstLabelledRequest`: the label of the earliest labelled attempt, by creation time, for Auto and manual turns alike. Attempts created in the same millisecond are ordered by usage id, which is deterministic but not their request order | `mixed` |
| `partialLabels` | `mixed`: a turn with labelled and unlabelled answer attempts | `partial` |
| `errorAttempts` | `includeInCost`: errored billed attempts add to cost and give selection and label evidence, and a turn with only errored attempts has verified spend | `reportSeparately`: errored attempts are reported in the error fields only, and a turn with only errored attempts is unmatched, with its requests and cost in `coverage.errorOnlyUsage` |
| `partiallyMatchedTurns` | `reportAsUnmatched`: a turn sharing usage with another closed turn is counted in coverage, not grouped | `includeMatchedSpend` |

Agreeing labels count once. A turn with no label is `unknown`. The partial rule applies before the competing rule, and an errored attempt without a label does not make a turn partial. Coverage counts the turns with competing labels and the partially labelled turns. Per-turn cost divides by the closed turns with verified spend in each group. Costs are integer sums; the core does not round, so `costPerClosedTurnMicrodollars` can be fractional, and rounding happens at display. No turn row of the organization is dropped silently: each one closed in the period is in a group, in coverage as unmatched or partially matched, or counted in `coverage.duplicateTurnRows` when it repeats an earlier row's turn key; a row whose close time does not parse is counted in `coverage.invalidRows`; only rows closed outside the period are left out. Usage rows whose creation time does not parse, or whose cost in the usage window is not a finite integer, are also counted in `coverage.invalidRows` and used nowhere else. The groups, with their error cost under `reportSeparately`, and the cost buckets of coverage (unmatched answer and error usage, partially matched turns under `reportAsUnmatched` and, under `includeMatchedSpend`, the partially matched turns that are not grouped, error-only turns and classifier charges) add up to the organization's valid usage in the period, plus the lookback usage of the turns those figures include.

## Turn comparison

[`turn-comparison.ts`](turn-comparison.ts) builds on the grouping core and applies the minimum group size. `buildTurnComparison` returns two parts with their own types, and only `display` may be mapped to a procedure or shown:

- `display` (`TurnComparisonDisplay`) holds the visible comparison groups and nothing else: no totals, coverage or counts that include hidden groups, so no combination of its fields gives a suppressed count. Its figures do not change when hidden groups grow, shrink or disappear.
- `internal` (`TurnComparisonInternal`) holds the rules applied, the coverage totals (unmatched, error-only and partially matched turns with their usage, invalid rows), `competingLabelsBySelection` and `suppressed`. They all include hidden groups, so they are not for display.

The gated `autoRoutingAnalytics.getTurnComparison` tRPC query calls `readTurnComparison` in [`read-turn-comparison.ts`](read-turn-comparison.ts), which returns only `display.groups`; the internal helper keeps both parts.

`competingLabelsBySelection` reports, per selection, how often its grouped turns had competing labels and their share of its spend, over all its groups, visible or not. `suppressed` counts the hidden groups and their closed turns.

The per-selection rows of `competingLabelsBySelection` are internal: if they are ever shown or shared beyond the internal check, they must pass the minimum group size again.

The comparison takes the grouping rules and two more (`TurnComparisonRules`, defaults in `DEFAULT_TURN_COMPARISON_RULES`):

| Rule | Default | Alternative |
|---|---|---|
| `minimumGroupTurns` | `10` distinct closed turns on each displayed side of a task type's comparison, per Auto tier. An Auto tier group is shown only when it and the manual group both meet it; the manual group is shown only when it meets it and at least one Auto tier group is shown, so a task type with no qualifying Auto tier shows neither side. Each `unknown` selection group must meet it on its own | Any non-negative integer; `0` suppresses nothing |
| `minimumGroupUsers` | `null`: no minimum of distinct users, and users are not counted | A positive integer, applied like `minimumGroupTurns` |

Callers apply any filters to the inputs, so the minimums apply after filters. A retry does not raise a side's size, which counts distinct closed turns. Costs are not rounded; rounding happens at display. The minimum group size has not had its privacy review, which is due before launch.

## Reading closed turns

[`readTurnRows`](turn-row-source.ts) reads one authorized organization in a repeatable-read, read-only replica transaction. The caller supplies the organization and a half-open period `[start, end)` of at most seven days. `closedTurnsAvailableSince` gives the earliest recorded close in the organization, or `null` if there are none. The internal helper `getTurnComparison` in [`turn-row-source.ts`](turn-row-source.ts) passes the rows to the grouping and suppression rules above; the exposed procedure reads them through `readTurnComparison` in [`read-turn-comparison.ts`](read-turn-comparison.ts). `readTurnRows` and the internal helper are not exposed; the only exposed entry point is the gated `autoRoutingAnalytics.getTurnComparison` tRPC query described under [Procedures](#procedures).

### Resumed turns and spend

For each user and session with a close in the period, the reader considers all its close records in that organization. A row listing another row as a continuation absorbs its message IDs, including through chains. The root keeps its own time and reason even when its continuation closed first. Only roots closed in the period count. An isolated cycle uses the earliest close, then the lowest message ID. Switching organizations leaves each organization's roots and continuations separate.

The reader takes billed cost by default. For `costSource: 'market'` a missing market cost contributes zero. It matches attempts by user, original session and client request ID within the organization. The shared request source must supply the recorded client request ID. A missing ID leaves an answer in the period unmatched. For example, a turn and its resumed continuation with 3 and 4 cents in one organization cost 7 cents together even if the same user and session incur 9 cents in another organization.

Usage starts 24 hours before the period. An earlier continuation can extend its turn's window back to 24 hours before the earliest continuation close, capped at seven days before the period start, inclusive. A separate, disjoint read fetches that earlier range only for the affected user and session pairs. Each turn applies its own start. A request unmatched in an earlier period can match a turn in a later period, so coverage across periods can overlap.

### Manual labels

The attempt key is `(usage_id, created_at)`, where the timestamp comes from the UUIDv7 mint time. Billing time can differ. A retry can point into another month through `(request_claim, label_created_at)`. The label must also match the attempt's numeric user ID. The grouping key preserves both claim and timestamp so a later label with the same claim cannot replace a missing one. The grouping core checks the stored attempt user against the usage user and uses only labelled claims.

### Cutoff coverage

For shortened windows the reader checks for matching, non-classifier requests between each uncapped start and the seven-day boundary. It counts affected turns once and excludes the older spend. Both usage and metadata timestamps must fall inside that range. The check groups probes by user and session, then compares each turn's own start against matching message IDs.

This last statement runs in a savepoint with a one-second budget, shortened further by any smaller positive organization timeout. On timeout the report still returns. `internal.coverage.turnsWithUsageCutOff` is then `null`, and `readTurnRows` sets `cutOffCountAvailable` to false. A completed check with no matches yields zero. Other database failures follow the normal usage error path.
