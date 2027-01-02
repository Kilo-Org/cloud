# Usage contracts

Shared usage request/response schemas, inferred types, and enum definitions for
the gateway, usage-ingest Worker, and usage writer. Runtime dependencies are
limited to Zod and `@kilocode/auto-routing-contracts` (which also provides the
re-exported `GATEWAY_HEADER_VALUE_MAX_LENGTH` from `src/index.ts`); keep this
package independent of Next.js and database packages.

Import contracts and usage enums directly from this package. Database/type
alignment checks belong in web-shared
(`usage-record-contract-alignment.ts`), outside this package. Preserve nullable
fields, safe integer limits, ISO timestamps, optional bouncer data, and unknown-key
stripping when changing the contract. The safe-integer rule covers every
microdollar and token-count field in `UsageRecordRequest` and its metadata,
including `market_cost`, `non_inference_cost`, and `prior_microdollar_usage`.

Non-LLM usage messages are tagged envelopes built by the single
`taggedQueueMessageSchema` factory in `queue-envelope.ts`:
`{kind, v: 1, record}`. A new provider contributes only its kind literal and
record schema; an LLM usage message stays untagged.

## Exa usage

`exa.ts` defines the record that the Exa route passes to `recordExaUsage` and
that `/api/internal/exa-usage/record` accepts. It is separate from the LLM
usage record and rejects unknown keys. `id` and `occurredAt` are the writer's
idempotency key, so every resend must reuse them.

`costMicrodollars` carries the documented per-call maximum
`EXA_MAX_COST_MICRODOLLARS_PER_CALL`. One Exa call cannot cost more at the
published rates, so a larger value is not one call's cost and is refused before
the write. The writer answers `duplicate` for a replay of an idempotency key and
`rejected` when it cannot resolve the payer the record names; `rejected` means
nothing was written and the record must not be sent again.

## Enkrypt usage

`enkrypt.ts` defines the write that the AI gateway hands to
`/api/internal/enkrypt-usage/record` and that the writer persists. It rejects
unknown keys, accepts any GUID as `organizationId`, and defaults an omitted
`guardrail` to `input` so older senders stay compatible. Senders omit
`detectorsFired` when no detector fired, so only writes with a detection need a
writer that knows the field. `scannedCharacters` is optional so writes from
older senders stay valid; it is stored as `scanned_characters`. A sender that
includes it on every write must deploy only after the writer and the
usage-ingest Worker accept it. `totalCharacters` is obsolete and not stored:
the writer accepts it only for backward compatibility with gateways deployed
before its removal, and each scan's `total_characters` is kept in the guardrail
report in the request's provider metadata. `id` and `occurredAt`
are the writer's idempotency key. Its enum literals are checked against the
database types in `usage-record-contract-alignment.ts`.

## Classifier usage

The auto-routing Worker constructs `auto-routing/classifier` usage records and
hands them to its conversation Durable Object from `waitUntil`, independently
of the `/decide` response or a later session turn. The DO persists each event
before delivery through `@kilocode/worker-utils/usage-writer-client` to the web
app's `/api/internal/usage/record` endpoint. Its usage UUID is derived from the
conversation, classifier model, exact content hash, call kind, and request start.
Retries reuse the entire event, and `recorded` or `duplicate` acknowledges it.
Unavailable writes remain under `usage:<id>` and use exponential alarm retries.
The alarm also sweeps decision-cache entries; cache expiry never deletes usage.
Each alarm pass explicitly replaces the fired alarm with the earliest remaining
retry or cache expiry; ordinary writes preserve an earlier future alarm.
Writes still unavailable at the retry horizon emit
`auto_routing_classifier_usage_dropped` and require operational investigation.

The Worker returns zero classifier cost once it owns billing. The gateway must
retain billing for positive-cost responses from older workers. Either rollout
order is compatible: gateway-first still bills old workers; worker-first makes
old gateways skip their classifier row because the new worker returns zero.
Do not remove the gateway's positive-cost compatibility path until all workers
use worker-owned billing.
