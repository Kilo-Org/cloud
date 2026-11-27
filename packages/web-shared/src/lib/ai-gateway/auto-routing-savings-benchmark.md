# Published benchmark data for savings reports

`getSavingsBenchmark(router)` reads the latest published Efficient or Frontier
routing table through the existing authenticated benchmark admin client. Custom-pool
reporting is Phase 2; T26 owns the custom-pool default comparison, outside this reader's
scope. Call once per report and use that snapshot
for every day in the report so the version and minimum score remain consistent.
The reader has a three-second deadline and no additional report cache; the origin's
existing publication cache and its freshness bounds still apply.

The result carries `router`, `version`, `publishedAt`, `minAccuracy` and `subtasks`.
Each subtask is keyed by the taxonomy's `taskType/subtaskType` route and contains
`{ model, variant, accuracy, avgCostUsd }` candidates. Model/variant pairs stay
separate. Legacy `reasoningEffort` is normalized to `variant`; no variant is `null`.

`accuracy` is the published score in [0, 1] that routing ranks by, not an observed
user completion rate. For Efficient and Frontier it is a pooled estimate: each route's
mean test-case score, including partial credit, shrunk toward that model/variant's
average over all scored routes when the route has few cases. It is not the raw
per-route mean. During the transition, held routes copied from older tables may still
carry unpooled values. `avgCostUsd` is the published average
measured USD cost per benchmark case with reported cost. It is not the current model
price, estimated request cost, or cost per token. Zero is a valid measured value.
The benchmark producer omits pairs with no graded cases or no reported costs.
An absent subtask has an empty candidate list; an absent model/variant is unavailable
for that subtask and must not be substituted with another variant or a zero cost.
Malformed published candidates (including missing costs) reject the read.

No publication returns `null`. Origin errors and timeouts reject the read rather
than masquerading as absent coverage. Published candidates below `minAccuracy`
are retained; this reader does not select baselines, apply eligibility rules, rank
models, query usage, calculate savings, or expose an org API. Report callers must
apply their existing org permissions and baseline rules separately. Published
routing tables can retain older measurements for held routes; this reader preserves
the publication exactly and does not claim that every candidate was measured anew.
