# Usage DLQ recovery

How to recover usage messages from a usage-ingest dead-letter queue (DLQ) without losing or
double-charging them. The [dead-letter alert](README.md#dead-letter-alert) tells you a DLQ has
grown; this runbook covers what to do next.

The procedure below is the one used on 23 November 2026 to recover 4,177 Enkrypt messages from
`usage-ingest-processing-dlq-eu` into `usage-ingest-enkrypt-eu`. Every original was removed only
after the writer confirmed it: 4,137 `recorded` and 40 `duplicate`, with no second charge.
Afterwards the source DLQ, the destination queue and the destination DLQ all held zero messages.
That run covered tagged Enkrypt messages only. LLM and Exa messages follow the same steps, but they
have not yet been recovered this way in production.

Replaying or removing messages changes production accounting. Run it only when the recovery owner
authorizes it.

## Owner

The DLQ recovery owner has **not been named**. See
[Who receives it](README.md#who-receives-it). Until someone is named, whoever triages the alert in
#kilo-o11y-alerts owns it. That person keeps the messages intact and escalates to the
usage-ingest maintainers. They do not run a replay on their own authority. Naming the owner is a
human decision, and this runbook does not make it.

## What is safe and what is not

- **Safe:** reading queue metrics, the dashboard's **Messages → List** preview, and the API
  [peek](https://developers.cloudflare.com/api/resources/queues/subresources/messages/methods/peek).
  None of these remove messages.
- **Never:** the dashboard's **Acknowledge messages** button, or a purge, before the writer has
  confirmed that exact message. Either one deletes the message permanently, without replaying it.
- **Never:** attach a consumer to a DLQ. Queue preparation fails closed if the dedicated tagged
  DLQ has one.
- DLQs keep messages for 14 days (see [Retention](README.md#retention)). The metrics API can return
  no oldest-message timestamp (`0` means unknown). Do not assume there is time left. Estimate the
  age from the `usage_ingest_final_attempt_failed` logs or from the backlog history instead.

## Identity: send the original body unchanged

The writer deduplicates on the record's identity. A replay is safe only when it sends the original
body byte-for-byte as a JSON value. Do not rebuild or re-stamp it.

| Kind | Body | Writer identity | Effect of a changed identity |
|---|---|---|---|
| LLM (untagged) | Original untagged body | `core.id` + `core.kilo_user_id` | A new `core.id` is a new usage row and a new charge |
| `enkrypt_usage`, `v: 1` | `{"kind":"enkrypt_usage","v":1,"record":...}` | `record.id` + `record.occurredAt` | A different `occurredAt` creates a new ledger row and can charge again (see [Replay identity and partial failure](README.md#replay-identity-and-partial-failure)) |
| `enkrypt_usage_batch`, `v: 1` | `{"kind":"enkrypt_usage_batch","v":1,"record":{"records":[...]}}` | Each entry's `id` + `occurredAt` | Same as single Enkrypt, per record |
| `exa_usage`, `v: 1` | `{"kind":"exa_usage","v":1,"record":...}` | `record.id` + `record.occurredAt` | Same as Enkrypt |

Peek can return `body` as a JSON string or as base64. Decode it, check that it parses and matches
the expected kind, then push the decoded value with `content_type: "json"`. Skip and leave in place
anything that does not parse, has an unknown `kind` or `v`, or is missing a valid id. For tagged
records, check the UUID `id` and parseable `occurredAt` on `record` or on every
entry of `record.records` for a batch.

## Destination by kind

Send each message to the source queue that currently processes its kind. Do not send it back to a
DLQ.

| Kind | Production destination |
|---|---|
| LLM | `usage-ingest-processing-eu` (the global source only after a routing rollback) |
| Enkrypt and Exa fallback | `usage-ingest-enkrypt-eu`, the [dedicated tagged queue](README.md#dedicated-tagged-queue-enkrypt-and-exa-fallback); a routing rollback never moves it |

Before sending, read back that the destination exists, is not paused, and has exactly one
consumer, the `usage-ingest` Worker. If there is no consumer, the replayed messages wait there
undrained. Any queue whose consumer runs this Worker processes every kind. Choosing the destination
by kind keeps the replay load on the consumer and writer class that normally carry it.

## Credentials

- For triage, use a read-only token. Reading metrics and peeking need only **Queues Read**:
  Cloudflare's
  [peek reference](https://developers.cloudflare.com/api/resources/queues/subresources/messages/methods/peek)
  lists Queues Read as accepted.
- Push and purge need **Account → Queues → Edit** (Queues Write), scoped to the account that owns
  the queues. Get that token only once the replay is authorized, because it can delete messages. A
  read-only token is rejected at push time and nothing is enqueued, which is what happened on the
  first attempt on 23 November.
- Verification reads Workers Observability telemetry for the `usage-ingest` service.
- Pass tokens through an environment file or a private prompt. Never print, log or commit them.
  The working files hold message payloads, so keep them outside the repository and the notes, with
  mode `0600`.

## Procedure

### 1. Triage

1. Read the backlog of every usage DLQ: `usage-ingest-processing-dlq-eu`,
   `usage-ingest-enkrypt-dlq-eu`, and the global `usage-ingest-processing-dlq`. Repeat after a
   few minutes. A steady non-zero count with zero consumers means messages are stuck. The
   dashboard's average-backlog chart is a history over the chosen range, not the current count.
2. Preview a sample (dashboard List or API peek) to learn which kinds are present. A sample does
   not prove the whole DLQ is a single kind, so classify every message as you peek it.
3. Note the source queue the messages came from, and the cause: an outage, a consumer that could
   not route a kind, or an invalid body. If the cause is still active, fix it first. Otherwise
   replayed messages fail again and end up in the destination's DLQ.

### 2. First bounded batch

1. Peek a small batch (20 on 23 November). Peek does not return a stable set: later peeks can
   return different messages. So record the **full original body**, the Cloudflare message `id`
   and the peek `ref` together, at the moment you decide to replay that batch. Saving only usage
   ids does not let you replay those exact messages later.
2. Optionally confirm in PostgreSQL that the records are missing. Run a read-only query on the
   primary, returning only counts. The writer's deduplication already prevents a double charge, so
   this check before sending is for understanding the incident, not for safety. The check after
   sending, in step 3, is required.
3. Write a journal entry before every external call. Record the stages `enqueue-attempt`,
   `enqueue-accepted`, `writer-confirmed` and `purge-result`, each with the usage id, the
   `occurredAt` for tagged records, the source message id and the send time.
4. Push the batch with
   [Push Message Batch](https://developers.cloudflare.com/api/resources/queues/subresources/messages/methods/bulk_push).
   Keep each request to 100 messages and under 256 KB.
5. Verify every message in the batch (step 3 below) before you send more. Each message is
   reconciled on its own. Remove each confirmed original (step 4) even if others in the batch are
   unresolved or Exa `rejected`; those stay in the DLQ.

### 3. Verify writer acknowledgement, not queue acceptance

A successful push means only that Cloudflare stored the copy in the destination queue. It does not
mean the usage is recorded. The destination consumer can still get a writer 429 or 503, retry up to
20 times, and then dead-letter the copy into **its own** DLQ, which may not be the DLQ it came
from.

First, find the writer outcome in Workers Logs for `usage-ingest`: a `usage_ingest_processing`
event that matches all of these:

- `queue` is the destination, and `usage_kind` matches (absent for LLM);
- `usage_id` is in the batch, and the event timestamp is at or after that batch's send time;
- `queue_action` is `ack`, and `outcome` is `recorded` or `duplicate`.

That event is not enough on its own to remove an original. The log carries only the usage ID, and
the push response returns no message IDs to correlate with. So an event from a different delivery
that shares the usage ID but not the full writer identity would look the same. Before you purge
any original, confirm its exact identity with a read-only query on the PostgreSQL primary:

| Kind | Ledger row to find |
|---|---|
| LLM | `microdollar_usage` with `id` = `core.id` and `kilo_user_id` = `core.kilo_user_id` |
| `enkrypt_usage`, `enkrypt_usage_batch` | `enkrypt_usage_v2` by `(id, created_at)` matching **each** record's `id` and `occurredAt` |
| `exa_usage` | `exa_usage_log` by primary key `(id, created_at)`, where `created_at` is `record.occurredAt` |

For an Enkrypt batch, the processing log identifies only the first record. Keep the
entire original message until every record is confirmed. If any row is absent,
the message is unresolved. The 23 November run relied on the log match
alone; this check is stricter.

Keep at most one message per usage ID in flight, so each confirmation applies to one message.

A `duplicate` means an earlier delivery already committed that record. It is safe to remove. An Exa
`rejected` is also an `ack`, but it means the writer found no payer and recorded nothing. Leave that
original in the DLQ and give it to the owner. Do not remove it as recovered.

`retry` events during a replay are normal. On 23 November some replayed messages first got writer
`429` `queue_limit` responses and were recorded on a later delivery. Logs can also arrive after
the window you queried. Re-query a wider window that starts at the earliest unconfirmed send time,
split into slices of 30 to 60 seconds, before you conclude anything. If a slice reaches the query's
event limit, treat it as incomplete. Do not read it as missing events. A message with no matching
event is **unresolved**, not failed.

### 4. Remove only confirmed originals

1. Purge exactly the confirmed originals by their peek `ref` with
   [Purge Peeked Queue Messages](https://developers.cloudflare.com/api/resources/queues/subresources/messages/methods/purge),
   in groups of 50 or fewer.
2. A `ref` belongs to one peek. If you need a fresh one, peek again and take the `ref` only from
   a message with the same Cloudflare message id and, for tagged records, the same
   `occurredAt`.
3. Stop on any `errors` in the response. A ref listed under `warnings` was **not** removed. Record
   it and leave it for the reconciliation in step 6.
4. Never purge a message that is unresolved, unparseable, of an unknown kind, or Exa `rejected`.

### 5. Continue in bounded batches

Once every message in the first batch is either confirmed and removed, or set aside as unresolved
(or Exa `rejected`) and left in the DLQ, repeat peek, push, verify and purge. Journal each message
you set aside with its usage ID, source message ID and reason. Skip those messages, and anything
already sent, when you peek again, so nothing is resent.

On 23 November that meant peeks of up to 100 messages and no more than about 200 to 250 sent but
unconfirmed messages at once, with a pause of a few seconds between rounds. Do not resend a usage
id that is already sent and still waiting for confirmation. Re-query the logs for it instead. Stop
if the destination's own DLQ starts to grow, or if writer retries keep rising.

Peek has no cursor, so set-aside messages can keep coming back and hide the rest of the DLQ. Stop
after a bounded number of rounds that bring no new message. On 23 November the run stopped after 8
such rounds, or 24 while sends were still waiting for confirmation. If the backlog is then still
larger than the number of messages you set aside, escalate to the owner with the journal and the
backlog count. Do not purge set-aside messages to make room, and do not attach a consumer to the
DLQ. The remaining messages stay retained until the owner decides.

### 6. Partial runs and restarts

- If a run stops, rebuild the state from the journal. A message that was sent but is not yet
  confirmed is reconciled as step 3 describes, and then removed. Do not send it again. On
  23 November, 262 messages that had been sent were confirmed later from a wider log window and
  removed without a resend.
- If a push response is ambiguous (a timeout or a lost reply), treat the batch as possibly
  accepted and verify it from the logs. Resending the unchanged body is safe for identity, but it
  adds load.
- Anything left unresolved stays in the source DLQ until the owner decides. Note its usage id and
  why it is unresolved.

### 7. Reconcile and recheck

1. From the journals, the number of originals removed must equal the number confirmed `recorded`
   or `duplicate`, with no removed message lacking a confirmation.
2. Re-read the backlog of the source DLQ, the destination queue and the destination's DLQ, plus
   the other usage DLQs. On 23 November all three were 0 at the end.
3. A replayed copy that dead-letters again is now in the destination's DLQ. Recover it with this
   same procedure.
