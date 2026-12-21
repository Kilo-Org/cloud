# Draft routing preview comparisons

`POST /api/v1/auto-routing/preview` returns `comparisons`, whose contract and
consumer caveats are the `.describe()` text on
`AutoRoutingPreviewComparisonsSchema` in `@kilocode/auto-routing-contracts`.
The gateway builds the field through that schema. Each row's cost is
`avgCostUsdPerBenchmarkCase`, and the row marked `predicted` is the response's
top-level `model` and `predictedVariant`.

The auto-routing worker sends the benchmark numbers it decided from in its
private comparison context: each eligible pair's `accuracy`, `avgCostUsd` and
`benchmarkRuns`, the table's `minAccuracy`, version and `tableGeneratedAt`, and
the numbers for the caller's current model when the gateway sent one and the
table measures it. The gateway resolves
the current model's alias and checks it against the caller's routing policy
once, before calling the worker. It then filters the worker's pairs by the same
per-request policy check, labels task fit, and builds rows. It reads no
benchmark publication, usage or billing data of its own.

A comparison is unavailable rather than wrong: a worker without a context, or
one that predates benchmark numbers, yields `status: 'unavailable'` with a
reason, and the preview's selection and classification stay available. Deploy
the worker before the gateway.

Each row carries `benchmarkRuns`, the route's own count of graded benchmark
runs for the pair, counting every repetition and errored run, and the
comparison carries `tableGeneratedAt`, the table's build time rather than a
measurement time. Both are always present and null when unknown: a table
without per-pair counts, a pair measured more than once on the route, or a
worker that predates the fields. The context and the public view share one
schema per field, so an accepted context value cannot fail the public parse.

The preview does not establish an organization's reporting coverage start
date, and adds no minimum-sample label.
