# Draft routing preview comparisons

`POST /api/v1/auto-routing/preview` returns `comparisons`, whose contract and
consumer caveats are the `.describe()` text on
`AutoRoutingPreviewComparisonsSchema` in `@kilocode/auto-routing-contracts`.
The gateway builds the field through that schema. Each row's cost is
`avgCostUsdPerBenchmarkCase`, and the row marked `predicted` is the response's
top-level `model` and `predictedVariant`.

The auto-routing worker sends the benchmark numbers it decided from in its
private comparison context: each eligible pair's `accuracy` and `avgCostUsd`,
the table's `minAccuracy` and version, and the numbers for the caller's current
model when the gateway sent one and the table measures it. The gateway resolves
the current model's alias and checks it against the caller's routing policy
once, before calling the worker. It then filters the worker's pairs by the same
per-request policy check, labels task fit, and builds rows. It reads no
benchmark publication, usage or billing data of its own.

A comparison is unavailable rather than wrong: a worker without a context, or
one that predates benchmark numbers, yields `status: 'unavailable'` with a
reason, and the preview's selection and classification stay available. Deploy
the worker before the gateway.

The preview does not establish an organization's reporting coverage start
date; coverage metadata is out of scope here.
