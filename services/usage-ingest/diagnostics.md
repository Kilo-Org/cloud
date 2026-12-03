# Queue delivery diagnostics

Diagnostics are always on. The publisher logs enqueue start plus every accepted
or unavailable result; the consumer logs every handler entry and repeats the same
batch identity and handler-entry time on every processing outcome. No random
sampling applies to these records: each valid test usage ID can join across
stages. Existing processing outcome logs remain enabled, including `queue` for
old/EU filters.

The independent phase sampling described in the service README under
[Processing](README.md#processing) still applies only to the
`handler_entry_queue_age_ms` and `slot_wait_ms` fields on processing
outcomes; it does not gate the diagnostics above.

| Event | Fields and boundary |
|---|---|
| `usage_ingest_enqueue_start` | Validated `usage_id`, `publisher_entry_at_ms`, `before_send_at_ms`; emitted before the existing single send |
| `usage_ingest_enqueue` | Validated `usage_id`, `accepted` / `unavailable` outcome, `after_send_at_ms`, monotonic `send_duration_ms`; accepted sends repeat entry/before times and expose valid optional returned `queue_backlog_count`, `queue_backlog_bytes`, `queue_oldest_message_at_ms` |
| `usage_ingest_enqueue_observed` | LLM-only `warn` with validated `usage_id`, `unavailable` outcome and monotonic `send_duration_ms` when the observed send rejects |
| `usage_ingest_enqueue_observation_unregistered` | `warn` with the validated `usage_id` only, when `ExecutionContext.waitUntil` throws while registering the observation; no exception text |
| `usage_ingest_handler_entry` | `queue`, local invocation `batch_id`, actual `batch_size`, handler entry and per-message start epochs, queue message ID/timestamp, attempts, validated usage ID/event timestamp, optional batch backlog sample; emitted before that message's writer call |
| `usage_ingest_processing` | Existing per-message writer duration/outcome/disposition plus `queue`, the same batch identity and handler entry |

Times ending `_at_ms` and `message_timestamp_ms` are epoch milliseconds. Elapsed
send/writer durations use `performance.now()`. `batch_id` is local
diagnostic identity, not a Cloudflare batch ID. For serial multi-message batches,
`handler_entry_at_ms` is shared; `message_start_at_ms` includes time spent on prior
messages. Retries and duplicate publications may share a usage ID: retain queue
message ID, attempts and batch identity when joining.

No user ID, prompt, payload, credentials, cookies, URL or exception text is logged
by these diagnostics.

Send results and batch metadata are optional runtime boundaries: absent or invalid
fields are omitted. `oldestMessageTimestamp` is accepted only as a finite `Date`,
matching installed types; strings/numbers are deliberately omitted until hosted
shape is verified. No per-event `metrics()` call is added. Diagnostic formatting,
metadata and log-sink errors cannot convert an accepted send to a 503, republish,
or change the processing outcome log's ACK/retry disposition. The shared writer's
existing response validation and overload failure still determine disposition.

For LLM main sends, the settlement promise emits the single enriched accepted
`usage_ingest_enqueue` line. The Worker registers that promise with
`ExecutionContext.waitUntil` before it waits for the send. This covers settlement
after a hedge-first response and is intended to cover a caller disconnect. An
asynchronous rejection still produces the `usage_ingest_enqueue_observed` warning
when a context is present. A synchronous throw or a rejection handled by the
response path still emits the ordinary unavailable result.

If registration throws, the Worker logs
`usage_ingest_enqueue_observation_unregistered` and uses the same settlement
promise for the response. The observation has up to the shared 30 s allowance
after response or disconnect. A hard kill or longer stall can lose the record.
Queue acceptance describes a send result. Persistence is confirmed separately.

## Queries across versions

Select `event == "usage_ingest_enqueue"` and `outcome == "accepted"` for send
counts and durations across both versions. Keep `usage_kind` in the filter when
distinguishing tagged sends from the LLM stream. Older Workers also emitted
`usage_ingest_enqueue_observed` on acceptance. Including both event names in
the success population counts that send twice. Migrate selectors that used
the observed event for successful send timing before deploying this change.

For historical disconnect investigations, include an accepted legacy observed
record only when you can establish that the same publisher invocation lacks the
canonical result. Use the invocation identity for this check because retries
can share a usage ID. The fallback supplies elapsed send duration only. Keep
unavailable observed lines in failure investigations.

## Staging smoke gate (separate authorization and deployment)

1. Confirm both deployed versions/settings and exact source/config first. Send a
   small approved staging cohort with known usage IDs and reconcile persistence
   using the existing shared writer. This PR does not authorize or perform it.
2. Join enqueue start/acceptance, handler entry and processing records by usage ID;
   retain queue/message/attempt/batch fields. Confirm finite runtime
   timestamps, actual send/batch metadata shape and unchanged ACK/duplicate/retry
   behavior. Check missing-log coverage before computing tails.
3. Compare per-event publisher-before-send → handler-entry and accepted-send →
   handler-entry alongside monotonic send/writer durations. Queue delivery
   may begin before acceptance returns. Cross-system clocks and message timestamp
   semantics may differ; retain negative intervals and investigate them rather
   than adding or clamping unrelated counters. `queue_wait_ms` remains the existing
   clamped message-timestamp age at per-message processing start.
4. Backlog is a point-in-time sample, not active concurrency. Do not infer GraphQL
   concurrency, consumer execution geography or API latency improvements from
   these logs. Hosted timing/placement and performance benefits remain unmeasured.

Merge order is diagnostics → EU queue → batching → middleware. EU/batching config
refreshes must preserve the always-on diagnostics, generated types, `queue` in
outcome logs and the shared handler-entry timestamp/batch identity. Rerun the
combined runtime tests after composition; this PR changes no queue names, batch,
delay, retry/DLQ, concurrency or early-ACK policy.
