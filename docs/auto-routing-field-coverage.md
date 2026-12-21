# Auto routing field coverage in Axiom

Use the existing Vercel `usage_record_completion` event to chart missing routing metadata on saved Auto Efficient and Auto Frontier answers. Add a line time series named **Missing routing fields (%)** to the internal Axiom dashboard using the APL below. Use the dashboard time picker (start with the last hour) and choose **Ignore** for missing values so times without samples remain gaps. [Axiom time series setup](https://axiom.co/docs/dashboard-elements/time-series)

```kusto
['vercel']
| where ['vercel.projectName'] in ('kilocode-app', 'kilocode-ai-gateway')
| where ['vercel.environment'] == 'production'
| where message contains_cs 'usage_record_completion'
| extend completion = parse_json(message)
| where tostring(completion.event) == 'usage_record_completion' and tostring(completion.outcome) == 'recorded'
| project _time,
    usage_id = tostring(completion.usage_id),
    tier = tostring(completion.auto_routing_tier),
    expected = toarray(completion.routing_fields_expected),
    missing = completion.routing_fields_missing,
    sample_rate = todouble(completion.sample_rate)
| where isnotempty(usage_id) and tier in ('efficient', 'frontier')
    and array_length(expected) > 0 and sample_rate > 0.0 and sample_rate <= 1.0
| summarize arg_min(first_seen=_time, event_time=_time, tier, expected, missing, sample_rate)
    by usage_id
| extend _time = event_time
| mv-expand expected
| extend field = tostring(expected), weight = 1.0 / sample_rate
| extend field_missing = set_has_element(missing, field)
| summarize missing_pct = 100.0 * sumif(weight, field_missing) / sum(weight)
    by bin_auto(_time), tier, field
| sort by _time asc
| limit 10000
```

For a companion table, add `eligible_samples = count(), missing_samples = countif(field_missing)` to the final `summarize` before its `by` clause. Keep the terminal sort and limit. A final `project` after two `summarize` stages can silently cap the results at 1,000 rows. [Axiom summarize limits](https://axiom.co/docs/apl/tabular-operators/summarize-operator)

## Coverage

Candidate list coverage measures the snapshot received by the usage writer. It does not confirm that the separate, best-effort upload to the R2 provider metadata bucket succeeded.

The denominator for each field is the saved answers on which the writer expected that field. The numerator is the subset whose value was unknown at persistence. A field with no eligible samples has no point. An eligible field with no missing samples has a 0% point. Weight each sampled completion by the inverse of its logged sampling probability so a mix of sample rates does not make more heavily sampled releases or regions dominate the estimate. When every completion is logged, this is the observed missing share. Duplicate writes emit no coverage, and `usage_id` also deduplicates repeated deliveries of a recorded log within the selected window. The earliest delivery supplies both the values and the timestamp, which the query names explicitly and restores as `_time` because `bin_auto` bins only `_time`.

Both the direct gateway write and the Frankfurt HTTP writer emit coverage only for a newly recorded answer. The requested Efficient and Frontier strategies are grouped separately, and Balanced counts as Efficient. Organization Auto wrapper rows carry the wrapper ID, so their underlying tier is unknown to this query. Classifier, manual, custom, and other Auto strategies are outside this chart. An eligible saved dispatch has a saved dispatch outcome of Auto or fallback, or no saved outcome but other routing evidence. A dispatched answer that records an upstream error is still eligible. An answer saved with the `unavailable` outcome is excluded and emits no coverage, even when it carries a decision or labels, so it adds to neither the numerator nor the denominator.

| Fields | When expected |
|---|---|
| Dispatch outcome | An eligible saved dispatch: a saved Auto or fallback outcome, or decision, classification, or label evidence without a saved outcome |
| Task type and subtask | A decision, a classification, or at least one saved label |
| Picked model, routing table version, classification source, fresh pick model and mode, configured mode and source, candidate list and count | Evidence of a routing decision, including a preserved decision on a gateway fallback |
| Classifier attributes | Fresh or cached classification, an observed classifier attribute, or labels on a fallback without a pick. Immediate sticky picks omit classifier attributes, even when they retain labels and ranking data |
| Model switched | A recorded switch flag, a switch reason, different picked and fresh winner models or known variants, or sticky provenance establishing an incumbent |
| Switch reason | A confirmed switch or a saved reason establishing a switch on older replies |
| Fresh pick variant | A saved fresh-pick variant or a complete, nonempty ranking where every candidate carries a variant |
| Mode override | A saved override or a difference between the saved configured and effective modes |

Fallbacks without a decision or labels contribute only to dispatch outcome. A first pick can leave the switch flag and reason blank. Parent session and the variant of the final picked model are optional. The writer has no independent record of whether a parent header or a final picked variant applied when absent. A truncated ranking cannot establish that the winner had a variant because the winner can fall outside the reported list. A legacy answer with no routing evidence produces the original completion event. The chart starts with the first eligible coverage logs it can observe. Treat periods with no coverage logs as unknown. The Axiom chart has no consumer API or `dataAvailableSince` response field.

The log adds a bounded strategy label and field names only. Its sampling and existing Axiom access controls also apply to this signal.

## Local QA

Use the completion observer fixtures to check a first pick for each tier and the Balanced alias, a cached switch with missing values, a sticky keep, and a static fallback. To validate the APL in a non-production Axiom sandbox, use synthetic log messages from those fixtures. Include a later second copy of a recorded event with different missing fields (the earliest copy's values and bucket should win), a duplicate write event, and a legacy event without coverage. For example, one complete Efficient answer and one Efficient answer missing an expected task type in the same time bucket should give `eligible_samples=2`, `missing_samples=1`, and `missing_pct=50` when both sample rates are 1. If the missing answer instead has sample rate 0.5, the same sample counts give about 66.7%. An expected blank such as a first-pick switch reason creates no series point.

For the result-limit control, use 30 populated time buckets with a complete first pick per tier in each bucket and no variants. Use distinct usage IDs and fix the bucket width for the fixture. There should be 1,020 points (30 buckets × 2 tiers × 17 applicable fields).
