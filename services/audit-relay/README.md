# audit-relay

The audit pipeline sink (design sections 8.1, 8.2 and 8.5). Producers commit an audit row with the
transaction it describes and relay it to their own audit queue (`kilo-audit` for STS,
`kilo-audit-uts` for UTS, `kilo-audit-migration-proxy` for the migration proxy) as one gzipped
`AuditBatch` from `@kilocode/sts-contracts`. This Worker turns those streams of batches into two
sinks:

- **Axiom** (`kilo-audit`) — the hot, queryable copy, 90 days.
- **R2** (`kilo-audit-archive`, EU jurisdiction, bucket-lock rule of 400 days) — the immutable
  evidence archive, one gzip object per batch, hash-chained per stream.

It also signs hourly checkpoints over the chain heads and verifies the archive daily and monthly.
The same Worker serves STS, UTS and the migration proxy; no producer lives here.

## Message path

A queue message names no producer, so the queue does: each producer has its own audit queue per
environment, and the repository guard (`services/sts/test/repo`) lets only that producer send to
it. Before any stream sees a batch, the consumer checks it against its queue
(`src/relay/stream-producer.ts`; a dead-letter queue counts as its queue):

| Queue | Streams it may carry | Event `source` |
|---|---|---|
| `kilo-audit[-staging\|-local]` | `sts:<env>:<rest>` | `kilo:sts:<env>` |
| `kilo-audit-uts[-staging\|-local]` | `uts:<env>:<0-7>`, the 8 UTS audit shards | `kilo:uts:<env>` |
| `kilo-audit-migration-proxy[-staging\|-local]` (design Q66) | `migration-proxy:<env>:<rest>` | `kilo:migration-proxy:<env>` |

`<env>` is `production` or `staging`; the `-local` queues carry `staging`, the environment local
development uses. A batch that fails is refused
like an undecodable body: its bytes go to `dead-letter/unknown/`, and it pages
(`refused_queue_not_allowed`, `refused_stream_not_allowed` or `refused_source_mismatch`) through
the unknown bucket's hourly budget. It is acked only with proven R2 retention or backup custody,
never filed or paged under the stream it claims. So no producer can write another producer's
stream, its dead-letter prefix or its hourly page.

One `StreamDO` per audit stream (`idFromName(stream)`) is the single writer for that stream. It
holds the head `{ seq, hash }` and decides what a batch means before any sink is touched:

| State of the batch | Result |
|---|---|
| `fromSeq === head.seq + 1` | accepted, whole batch archived |
| `toSeq <= head.seq` | duplicate: compared with the archive (below), then acked with no archive write and no ingest |
| `fromSeq > head.seq + 1` | held in pending custody: the batch is stored and the message is acked (below). Above a cap, on a same-key conflict or when it cannot be encoded, it takes the gap path instead: `message.retry({ delaySeconds: 30 })` |
| `fromSeq <= head.seq < toSeq` | accepted, only the `head.seq + 1 .. toSeq` suffix is archived and ingested |

Every archived batch is acked: once its object is stored, nothing about the hot copy holds the
message. A held batch is acked once its bytes and its wake are durable. Only a failed archive
write, a failed duplicate or overlap check (R2), or a gap custody could not take retries a
message.

The consumer hands the StreamDO the decoded batch, exactly as before, so a mixed or rolled-back
deployment still exchanges the same RPC. Only when a batch has to be held does the object encode a
copy with the same capped helper the producer uses: the stored row is the canonical full batch
content, never a re-split or a truncated one, and an encoder failure takes today's retry path.

For an accepted batch the Durable Object, in order:

1. `hash = sha256(prevHash || canonicalJson(batch))`, starting from a 64-zero genesis hash.
2. Writes `streams/<stream>/<toSeq, 12 digits>.json.gz` holding `{ batch, prevHash, hash }` with a
   create-only put (`If-None-Match: *` in `onlyIf`; R2 returns null instead of storing when the
   key is taken,
   https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations),
   and the bucket-lock rule also rejects a write to an existing key. A taken key counts as success
   only when the stored object's `hash` matches. A different hash (or an object that does not
   decode) is a second writer: the batch is dropped and the page goes out.
3. Records the head in the registry object, then commits, in one atomic storage write, the head,
   a `pending` hot-copy row for `fromSeq..toSeq`, and, when no alarm is scheduled, an alarm 5
   minutes out. The archive is the evidence store, so the batch is committed as soon as its object
   is stored, and the delivery intent can never be lost behind an advanced head.
4. Ingests the events into Axiom once (`POST {AXIOM_URL}/v1/datasets/{AXIOM_DATASET}/ingest`)
   with `_time` set from the CloudEvents `time`; the event `id` stays in the body as the dedupe
   key. Success deletes the row. A failure leaves the row to the alarm and the message is acked.
   The ingest gives up after 3 s (`AXIOM_INGEST_TIMEOUT_MS`), a failure like any other.

### Hot copy

Axiom is the hot copy and cannot hold the stream hostage. Each owed row is
`{ stream, fromSeq, toSeq, reason, recordedAt }`, stored under its own key (`hot_copy:<toSeq>`);
rows are the archived ranges, so they never overlap, and `recordedAt` stays the archive time. A
failure stamps the row with `axiom_unavailable` (network error, no answer within 3 s, 401, 403,
408, 429 or 5xx; a 401 or 403 follows a token rotation until the secrets client revalidates, at
most 240 s), `axiom_rejected` (400, 413 or 422, the statuses about the payload), `axiom_refused`
(any other 4xx, such as a missing or renamed dataset), `secrets_unavailable`, `secrets_denied`,
`archive_unavailable` or `archive_unreadable`.

The StreamDO alarm owns every owed row. It delivers up to 50 rows per run, oldest first, reading
each row's events from its **archive object**, never from a queue message, so a forged redelivery
can never put events into Axiom. A run that listed a full page re-arms at once, and so does a
run that stops starting new rows after about 5 s (`HOT_COPY_DRAIN_BUDGET_MS`), so a long catch-up
yields the stream to waiting batches between rows. The row in progress finishes, and a rejected
row is always probed with the next row before the run stops. A stream-wide failure stops the run
and re-arms with backoff: 30 s doubling per failed run, capped at 15 minutes, with jitter in
[0.5, 1). While it is recorded, a new batch skips its own ingest and leaves the row to the alarm,
so an outage costs one Axiom call per stream per backoff step instead of one per batch.

Only two failures can belong to one row, and the row is then **parked**: moved to
`hot_copy_parked:<toSeq>`, which the alarm never lists, so any number of them cannot block or
slow the rows behind them.

- `archive_unreadable` (the row's archive object is missing, does not decode, or no longer starts
  at the row's `fromSeq`) parks at once: the archive changed under the relay.
- `axiom_rejected` parks only once a later row is delivered in the same alarm run. A rejection
  with no delivery after it, or two rejections in a row, is a stream-wide failure (a dataset or
  schema problem): every row stays owed under backoff and paging, and all of them are delivered
  once it is fixed. A batch whose inline ingest is rejected leaves its row to the alarm, which
  makes that call.

Every other reason, `axiom_refused` included, is stream-wide. A parked row stays in the
StreamDO's storage as a record of a range the archive holds and the hot copy will not; it blocks
nothing, and nothing outside the Worker can read or clear it (the Durable Objects are internal,
below).

Paging is per stream:

- A stream-wide failure pages its start only once it is real: two failed alarm runs in a row, or
  an owed row 5 minutes old. A blip that the next run clears pages nothing, and a change of
  reason is logged, not paged. A paged failure that still owes a row archived over 6 hours ago
  pages once more.
- A parked `axiom_rejected` row pages (`parked seq a..b (axiom_rejected)`).
- Those pages share a cap of one per stream per hour; a page the cap holds back goes out at the
  next failed run after the hour.
- A failure that recovers pages nothing: the `audit_relay.hot_copy_recovered` log line records it,
  every owed row is delivered, and no action is left. A recovery is not a page.
- `archive_unreadable` rows page outside the cap, because a changed archive must never wait an
  hour to be seen: the first at once, then at most one page per stream every 10 minutes summing
  up the rows found since (count, first and last sequence, running total). An alarm makes sure the
  summary goes out even when nothing else is due.

Apart from unreadable archive objects, a stream therefore pages at most twice an hour for its hot
copy (a start, or an age or parked page).

Owed rows are bounded by time, not by count: a row is about 200 bytes and each stream adds at
most one per batch, so a stream sending one batch per 5 s grows by at most 17,280 rows
(about 3.5 MB) per day of outage, far inside a Durable Object's storage, and the 6-hour page fires
long before that matters.

Secrets come from STS through `@kilocode/secrets-client` (`src/secrets.ts`):
`AUDIT_RELAY_AXIOM_TOKEN` and `AUDIT_RELAY_SLACK_WEBHOOK_PAGE`. One client serves the whole
isolate, keyed by the binding, so a later batch revalidates with `If-None-Match` and steady state
costs one `not_modified` round trip per 240 s. A read failure surfaces as
`SecretUnavailableError`; `retryable` maps to `secrets_unavailable` and a non-retryable `denied`,
`missing` or `not_granted` to `secrets_denied`; both are stream-wide failures. Nothing logs or
pages an event payload, a token, or a head value other than sequence and hash.

`canonicalJson` (sorted keys, no insignificant whitespace) is the one serialisation for both the
chain hash and the checkpoint signature. Changing it is a chain migration, not a refactor.

### Paging

Every page is one actionable episode, not a stream of status. `pageOperator` (`src/page.ts`)
appends the issue's own next step and the runbook section for it, so one message says what happened,
what the on-call engineer must do, and where the exact steps are. Nothing else goes to
`#kilo-on-call`: no success, progress or recovery notice, and no page without an action.

- **Shape.** `<issue> — next: <action> — runbook: <link>`. The text carries stream names, sequence
  ranges, counts, keys and reasons only, never an event payload or a secret.
- **Bounded and never thrown.** One page has a single `PAGE_DEADLINE_MS` (5 s) covering the secret
  read and the post; the webhook itself still gives up after 3 s (`SLACK_PAGE_TIMEOUT_MS`). At the
  deadline the request is aborted, and a secret read still pending is abandoned: it may warm the
  isolate's bundle cache but can never post late. A failure is logged as
  `audit_relay.page_undelivered` (the webhook did not accept it, `deadline` says whether the page
  deadline cut it) or `audit_relay.page_failed` (the secret could not be read), and the caller keeps
  its own outcome. The deadline bounds how long archive or verification work waits on a page.
- **Retry depends on the sender.** Each gap issue keeps its own retry deadline. After
  `PAGE_RETRY_MS` (5 minutes), the relay repeats the same text if it still applies. If the head
  moves and the stream still waits, the retry names the current sequence without shortening its
  deadline. If pressure clears, the relay drops the retry. Verifier and checkpoint senders retry
  on their next eligible work. Queue pages and parked backup summaries log delivery failures
  without a retry. A lost Slack response can lead to a duplicate delivery.
- **One page per episode.** A stream's `gap_episode` record lists the issues already delivered: a
  moving head, a re-formed gap or a second missing sequence inside the same stall pages nothing.
  The 80 % cap warning and the missing-sequence page ask for the same resend: at most one of
  them is confirmed in an episode, and the other is neither sent nor scheduled after it.
  The settle window starts when the relay observes no gap, held row, or turned-away range above
  the head. After 10 gap-free minutes, a confirmed page gets one resolution. An episode with no
  confirmed page closes silently. The first checkpoint failure in a continuous run pages, later
  failures stay quiet after delivery, and a successful checkpoint re-arms it.
- **Resolution owed until sent.** The settled episode stores the owed resolution (its open time and
  the settled head) before sending, keeps it when the webhook rejects it, and deletes the episode
  only on a confirmed send; a retry sends the same text. Renewed gap or custody pressure clears the
  owed resolution and reopens the same episode, so a resolution cannot describe a stream that is
  still stalled.
- **Bursts share a claim.** Dead letters, archive conflicts and mismatched duplicates claim one
  page per stream per hour (`page_claim:<kind>` in that stream's StreamDO), so a storm of one
  problem pages once.

### Pending custody

Queues do not preserve order, so a valid batch often arrives before the one that fills the gap in
front of it. The StreamDO no longer pushes it back to the queue: it stores the batch, encoded with
the same capped helper the producer uses, its range and a SHA-256 digest of its canonical content
as one `pending:<fromSeq>` row in the object's SQLite-backed store, together with the counters that
cap that store, in a single atomic write, and arms the one alarm. Only then does it answer
`pending`, and only then does the consumer `ack` the message. A crash between the insert and the
wake leaves the row and no acknowledgement; the redelivery finds the same range and content and is
a no-op ack. Rows live in the object's existing key-value store under its SQLite backend, exactly
like the head and the hot-copy rows, so no schema or migration tag is involved.

Draining is the ordinary accept path, never a short cut: the alarm takes the oldest held row,
re-checks that its stored bytes still hash to the digest written with it, and delivers any due
page **before** it can retry, stop or re-arm (the episode's missing-sequence page and 80 % cap
warning ask for the same resend, so at most one of them is confirmed per episode). Only then
does it call the same `accept` logic the queue uses (`accepted` archives it, `duplicate` proves the
archive already has it). Before the accept path may trim anything, a held row that overlaps
committed sequences is proven against the archive from `fromSeq` to the committed `head.seq`: each
object is read size-bounded (compressed and inflated caps), must belong to this stream and to its
key-derived `toSeq`, must tile the sequence, must hash to its own predecessor and batch, must link
to the previous walked object, and the walk must end at `head.seq + 1` with the last hash equal to
`head.hash`. Each wake proves at most 8 objects **in total** and stops at the same 5 s row-start
deadline; a custody-only cursor records the fixed target and how far the proof has advanced, so a
duplicate many objects behind the head is proven over several immediate wakes and then removed
directly as a duplicate (never through the single-object check).
The target is kept while the row is wholly inside it even if the head moves, and extended to the
current head only from a verified terminal hash when the row still extends past it. A head
regression, impossible cursor, or mismatched object, link, digest or hash keeps the row and the
head where they are and pages. The durable retry deadline, failure age and attempt count belong
to the exact held row (`fromSeq` and digest), not the moving head. The deadline is honoured before
any custody archive I/O for that row, whatever woke the object.
`fromSeq` order and one row at a time keep the chain straight; a row is deleted only after
`accepted` or `duplicate`, never on a conflict, an unreadable row or a failed write, and never to
"close" a gap the relay has not seen filled.

- **Capability.** `acceptBatch(batch, custody?)` keeps the historical RPC: only this build's main
  and DLQ consumers pass `true`. An older caller omits it and gets the previous gap outcomes, an
  older object ignores the extra argument and answers with an outcome every caller knows, and the
  internal drain never sets it, so it can never newly admit a row.
- **Bounds.** At most 256 rows and 16 MiB of charged bytes per stream (the encoded batch plus 256
  bytes for its key, range, digest and page metadata; a batch is at most 60 KB, so the row cap
  binds first and the byte cap guards a future batch-size change). A sequence above the 12-digit
  key range is refused to the gap path, because its key would not sort. Limits are checked before
  the write, and the row and its counters are one atomic write. At **80 %** of either cap a stream
  pages at most once per durable hourly window; a warning the window holds back is emitted at the
  next wake with no new arrival needed.
- **Fallbacks.** Above a cap, an encode or storage failure, a sequence above the key range, or the
  same `fromSeq` already holding different content (including a row whose stored bytes no longer
  hash to their digest) takes the gap path below: the message retries and finally dead-letters,
  and the accepted bytes are never replaced.
- **Work bound.** One custody slice archives at most 10 rows and stops starting rows after 5 s,
  then re-arms at once for the next eligible slice. A custody drain leaves the hot copy owed (no
  inline ingest), so the bounded hot-copy slice does that work afterwards. Each lane persists its
  own next attempt (custody's retry-not-before, pinned to the held row, and the hot copy's
  backoff), the drain gate honours it whatever woke the object, and the one alarm is moved to the
  earliest of those deadlines plus the watchdog: a wake for one lane never retries the other early,
  and pages still go out while a retry waits. Archive work runs first in the shared alarm, and both
  lanes only ever move the one wake earlier; an accepted batch also always leaves a five-minute
  hot-copy safety wake, even when a later custody wake already exists. A watchdog wake is kept
  while rows are held, written before the run's first archive, page or hot-copy I/O, so a kill
  mid-run never depends on the runtime's own alarm retries or on the next load; a wake also
  survives eviction.
- **Adoption and reads.** A custody append that finds its key taken reads it back size-bounded
  (compressed and inflated caps; the ordinary reader is unchanged), and adopts it only when its
  stream, range, predecessor and canonical events equal the row's and its chain hash recomputes
  from them; the ordinary path keeps its single stored-hash check and pays no extra read on a
  successful put.
- **Failures.** An archive write that throws keeps the row and the old head and sets the durable
  retry deadline (30 s doubling to 15 minutes, capped). A failed overlap verification, a changed
  payload, an archive conflict, an undecodable or unaligned row, or a held row that disagrees with
  the archive keeps the row, pages once for that stopped row (`cannot be archived (<reason>); its
  bytes are kept and the stream stops draining pending custody`) and stops draining that stream:
  only new evidence or an operator moves it. The watchdog keeps re-checking such a stream without
  paging the same row again.
- **Missing sequence and pressure.** If the head is still waiting for a sequence **an hour** after
  the stream's episode began, the episode pages even with no new traffic. The age is measured from
  the episode's first evidence, not from the latest expected sequence, so a head that advances
  through a backlog does not restart it, and the episode pages the missing sequence once however
  many gaps it crosses. A rejected page keeps its retry deadline even if the head moves. At that
  deadline it names the sequence the stream is still waiting for, not one already archived.
  The 80 % cap warning cannot send while a missing-sequence page is confirmed or still owed, and a
  confirmed cap warning covers the same resend: the episode sends no missing-sequence page after
  it, drops any rejected missing-page attempt and its cooldown, and schedules no deadline for
  them. A cap warning Slack rejected covers nothing, so the missing page still goes out.
- **A lone failing row.** A row that keeps failing its own archive write (and therefore never
  looks like a missing sequence) pages on its own failure age once the retry has persisted for the
  documented hour, once per episode and once per stopped row; its bytes and retry deadline stay
  untouched, and progress on a later row clears the stale age.
- **Page text** carries the stream, range, counts and reason, never an event payload.

**Deployment and rollback.** The rows need no schema: they live in the object's existing
SQLite-backed key-value store, with no migration tag, binding or setting. A binary older than this
change does not know the `pending:` rows: it keeps acking batches it cannot archive and never
drains held rows, so **reverting past this change while rows are held strands their bytes in
Durable Object storage**. Roll back only to a version that drains `pending:` rows; otherwise roll
forward. Turning custody off (new rows taking the gap path again) is safe only with a binary that
still drains held rows, because custody already accepted those messages.

### Duplicates

A redelivered batch is byte-identical to the one archived, so the StreamDO compares a duplicate
with the archive before acting on it. When an object ends at the duplicate's `toSeq`, a duplicate
that covers the whole object must re-hash, trimmed to the object's range, to the stored chain
hash, and one that covers only a suffix of the object (the producer split differently) must
serialise like the archived events. When no object ends at `toSeq`, the duplicate is a shorter
redelivery of a range a longer batch archived first (the producer's send threw after the queue
took the message, and it later sent the range again in a longer batch): the StreamDO lists the
first object after `toSeq - 1`, which covers `toSeq`, and the events both share must match. A
mismatch (`content`), no object covering `toSeq` (`unaligned`) or an object that does not decode
(`corrupt`) pages and acks the message. A duplicate never ingests anything: an owed row in its
range is the alarm's, delivered from the archive. An R2 failure during the comparison retries the
message. A duplicate costs one R2 read, plus one list and one read when no object ends at its
`toSeq`.

### Stalled gaps

Pending custody takes every valid out-of-order batch, so the gap record below now describes the
fallback: a batch above a custody cap, a same-key conflict, a storage failure, or a caller that
did not opt in. The StreamDO keeps one record per stream of the sequence it waits for
(`head.seq + 1`), when it first turned a batch away for it, and how many batches it turned away.
When the same gap has turned away **10** batches **and** is **5 minutes** old, the next batch is
retried as usual and the stream's episode delivers its missing-sequence page unless that issue or
the cap warning covering the same resend was already confirmed in the episode. Both thresholds
must hold: out-of-order delivery (several consumers, or a retried batch) routinely delivers a burst
of later batches first, which reaches the count in seconds, while one stuck batch retried every 30 s
reaches both together after about 5 minutes, well before its `max_retries: 24` (about 12 minutes)
send it to the DLQ.

An advancing head starts a new gap count, but does not by itself start a new page episode. The
same episode stays open while a gap, held row, or turned-away range above the head remains. It
closes only after the gap-free settle window. A later stall then opens a new episode.

### Dead letters

Since an archived batch is always acked, and a batch ahead of a gap now enters pending custody,
a message reaches the DLQ only when its archive write kept failing (60 s doubling to a 15-minute
cap, about 5.25 hours) or when custody could not take it (above a cap, a same-key conflict, or a
caller that supplied no envelope) and it stayed behind the gap for its 24 retries (about 12
minutes). The DLQ has **one** consumer (`max_batch_size: 100`,
`max_concurrency: 1`): it groups each batch of messages by stream, runs the streams in parallel
and each stream in sequence order, and offers each decodable batch allowed by its queue to its
stream again, so batches an R2 outage or a gap dead-lettered archive themselves once the cause is
gone, with no manual step: an `accepted` batch, a `duplicate` that matches the archive, or a batch
the stream takes into pending custody is acked with nothing kept. Once one batch of a stream is
still waiting, its later batches in the same delivery are not offered (they would only gap). Several
consumers would hold later chunks of a stream while an earlier one is still archiving and push
them all back behind its gap, so there is one.

Every other message has its raw bytes written to
`dead-letter/<stream or unknown>/<enqueue time>-<message id>.gz` in the archive bucket
(create-only, 400-day lock rule). A batch still behind a gap is retried after 30 s while its
stream's head has advanced within the last minute (a backlog that is draining), for its first 60
deliveries; otherwise, and after an R2 failure, every 15 minutes, up to the Queues maximum of 100
retries. When that write fails, the bytes go to backup custody (below) and the message is still
retried after 15 minutes, held or not: retention never replaces delivery. A create-only write
that finds its key taken proves only that the key is taken, so before an ack (a final delivery, or
a fate that is never offered again) the object is read back, bounded by the expected size, and
compared byte for byte; other bytes, no object or a failed read go to backup custody exactly like
a failed write (`stage: readback`). A waiting retry and a fresh write keep today's path with no
extra read. A message that cannot recover is paged, and acked only once its bytes are proven in
R2 or held by backup custody: a duplicate that disagrees with the archive (`duplicate_content`,
`duplicate_unaligned`, `duplicate_corrupt`), an archive conflict, an undecodable or refused body
(main queue or DLQ), or a batch still waiting at its final delivery. A final delivery whose bytes
are in neither place (`store_failed`) is logged (`dead_letter_write_failed`, then
`dead_letter_given_up` with `acked: false`), paged and retried instead of acked; Queues deletes it
after that delivery anyway (`max_retries: 100` is the Queues maximum and the DLQs have no
dead-letter queue of their own), so it is a real loss and is counted as one. Pages name the
stream and sequence range when known and allowed by the source queue, plus reason, attempt count,
and storage outcome. They include the key only when R2 holds the bytes, and never include the
payload. Each stream claims one page an hour from its StreamDO (`page_claim:dead_letter`).
The first deployment with this key also honors a current claim under `dead_letter_paged_at`.
Refused and undecodable messages share the `~unknown` object's claim. Every message is logged.
If the claim call fails, the message pages nothing (`pageClaimFailed` on its
`dead_letter_given_up` line, `paged: false`). Its queue disposition is unchanged. When Slack does
not accept the summary, `audit_relay.page_undelivered` records it.

A missing range can stall its stream. A dead-letter page reports custody, not permission to
re-send. Preserve any retained copies and open an incident with the audit-relay owners. Do not
replay, rewrite or disclose retained bytes. The owners must independently verify the authorized
producer and disposition before any confirmed recoverable range may be re-sent. See the
[dead-letter runbook](#on-call-runbook-dead-letter).

<a id="dead-letter-backup-custody"></a>
### Dead-letter backup custody

Retention of a dead letter's bytes, separate from its delivery. When the create-only write of
`dead-letter/<stream or unknown>/<enqueue time>-<message id>.gz` throws, or (before an ack) its
taken key does not read back as exactly these bytes, the DLQ consumer hands
the exact raw bytes, that key and the message's disposition (fate, reason, attempts, range) to
the StreamDO of the key's owner: the stream's own object, or `~unknown` for undecodable bodies and
refused batches, which never reach a stream's object. The object checks that the key is
`deadLetterKey(owner, enqueue time, message id)` and that it is that owner's object, then writes
the row (`dead_letter_backup:<key>`, with a SHA-256 of the bytes), its due-index entry
(`dead_letter_backup_due:<deadline>:<key>`), its counters and, when nothing earlier is scheduled,
the alarm for its first retry in one atomic write, and only then answers `held`. A repeated
handoff is a no-op `held` only when the stored row, active or parked, is intact (its bytes still
hash to its digest under its own key and object) and holds the same bytes byte for byte;
anything else for that key is refused and nothing is replaced. The rows never touch the head,
pending custody or the hot copy. Cost: warm admission of an ordinary batch does no backup I/O at
all. The backup counters are one initial record read when an object starts cold (with the
pending counters, to re-arm a lost wake) and one at the start of each alarm run. An alarm run
with a row still to write also reads the due index (the due batch, then the next deadline), and a
run of an object that holds any backup row reads the page-state record; every wake it arms reads
the current alarm, so it only ever moves that one wake earlier. Beyond those, backup I/O happens
only on a row's own transitions (handoff, write, retry, park) and page updates.

- **Draining.** The shared alarm runs the backup lane after the archive lanes, even when one of
  them threw. Per wake it reads only rows that are due, earliest deadline first, from the due
  index (so rows still backing off never hide a due one, whatever their keys), writes at most 8,
  and stops starting rows after 3 s. A row is checked against its own digest, key and object
  first. A write is create-only with R2's SHA-256 upload check; a taken key, or a write that
  threw, is read back bounded by the expected size and released only when its bytes equal the
  row's byte for byte (`audit_relay.dead_letter_backup_written`, `archive: written|existing`).
  An R2 failure keeps the row and backs off 30 s doubling to 15 minutes with jitter, moving its
  due entry in the same write (`dead_letter_backup_retry`, with the stage `put` or `readback` and
  an error class, never a key or message text). The next wake is the earliest due entry (at once
  when more rows are already due); while any row still owes its write the alarm also keeps a
  5-minute watchdog, and the constructor re-arms a missing alarm after a restart. Wakes only ever
  move the one alarm earlier.
- **Parked rows.** Two kinds leave the drain for good, keep their bytes under
  `dead_letter_backup_conflict:`, still count against the caps, and are logged as
  `dead_letter_backup_conflict`: an **R2 conflict** (the key already holds different bytes,
  `detail: size|content`) and an **invalid custody row** (the retained row no longer matches its
  own digest, key or object, `detail: row_integrity`; it is never written). They page one summary
  per object at most once an hour, with the counts of each kind, the first row's stream, range and
  kind (never its key or message id), and a link to this section. A summary the window holds back
  stays owed in the counters (`unpaged`), so a restart that lost the alarm re-arms it.
- **Incident escalation for parked rows.** Preserve any copies and open an incident for the
  audit-relay owners with the page time and reported details. Treat the reported stream and range
  as unverified. Do not delete, overwrite, export or replay either copy. The owners can locate
  the row through the `dead_letter_backup_conflict` log. This build has no export or release
  path for parked rows. An R2 conflict means the key holds different bytes; an invalid row means
  the stored row fails an integrity check. Treat either as a possible integrity incident.
- **Stuck rows.** A row still failing an hour after its handoff is logged once as
  `dead_letter_backup_stuck` and keeps retrying on its own. It does not page: there is no on-call
  action beyond R2's own status, and the loss guard reads the log.
- **Bounds.** At most 256 rows and 16 MiB of charged bytes per object (the body plus 512 bytes per
  row), conflict rows included; a body above 256 KiB is refused (a queue message is at most
  128 KB). A full store, a refusal or a handoff that cannot be proven keeps today's path: the
  message is logged as `dead_letter_write_failed` (with the `backup` reason) and retried, and at
  its final delivery it is not acked. `~unknown` shares one store for every undecodable or refused
  body of all producers.
- **Signals.** `dead_letter_backup_held` (warn) and `dead_letter_backup_retry` (warn) are retained,
  not lost. `dead_letter_write_failed` now means the bytes are in neither R2 nor custody;
  `dead_letter_backup_conflict` (parked, terminal) and `dead_letter_backup_stuck` (unsafe, still
  retrying) are counted apart from both.
- **Limits.** Custody keeps bytes, not delivery: a batch still waiting at its 101st DLQ delivery
  is given up and stalls its stream exactly as before, even with its bytes held. Rows live in the
  object's SQLite-backed key-value store, so no schema or migration tag is involved; reverting
  past this change while rows are held strands their bytes in Durable Object storage, so roll
  forward or back only to a build that drains `dead_letter_backup:` rows.

## STS token events

STS's service-token events travel this path like every other event (design 8.3); the relay
treats them as opaque rows. Shapes are built in `services/sts/src/audit/events.ts`;
`test/token-events.test.ts` here decodes, archives and ingests them, and STS's
`test/worker/token-audit-events.test.ts` proves the builders pass the producer-side check
(`assertRelayable`: the event schema, flat attributes only, and the single-message size) at their
largest (8 audiences, 63-character names, 127-character scopes). No event carries a token.

| Type | Stream | OCSF class / activity | Outcome | Attributes |
|---|---|---|---|---|
| `ai.kilo.sts.token.issued` | `sts:<env>:tokens:<shard>` | API Activity 6003 / Create 1 | `success`, actor `workload` | `workload`, `environment`, `identity` (`worker-binding`, `vercel`, `github`, `fly`), `kid`, `issuedAt`, `expiresAt`, `lifetimeSeconds`, `attestationCapped`, `tokenCount`, and the parallel lists `jtis`, `audiences`, `scopes` (one row per mint call) |
| `ai.kilo.sts.token.denied` | `sts:<env>:denials` | API Activity 6003 / Create 1 | `denied`, `outcomeDetail` = reason; actor `workload` (binding) or `service` (HTTP) | `environment`, `channel`, `reason`, `workload` (the actor), `audience` and `scope` (absent for a whole-call refusal), `count` and `windowStart` (identical denials merged per minute), `overflow`, `claims` (stable identity claims as `name=value`) |
| `ai.kilo.sts.token_key.rotated` | `sts:<env>:tokens:<shard>` | API Activity 6003 / Update 3, Delete 4 for `removed` | `success`, `outcomeDetail` = change; actor `system` | `environment`, `change` (`created`, `published`, `activated`, `removed`), `kid`, plus `activatesAt`, `retiredKid` or `lastTokenExpiresAt` |
| `ai.kilo.sts.token_key.revoked` | `sts:<env>:tokens:<shard>` | API Activity 6003 / Delete 4 | `success`, `outcomeDetail` `emergency removal`; actor `system` | `environment`, `kid`, `state`, `cause` (`listed`, `same_ring`), `replacementKid` |

Mints and denials for one workload in Axiom (`kilo-audit`; nested fields are flattened with dots):

```kusto
['kilo-audit']
| where type in ('ai.kilo.sts.token.issued', 'ai.kilo.sts.token.denied')
| where ['data.attributes.workload'] == 'web'
| project _time, source, type, outcome = ['data.outcome'], reason = ['data.attributes.reason'],
    audiences = ['data.attributes.audiences'], audience = ['data.attributes.audience'],
    scopes = ['data.attributes.scopes'], count = ['data.attributes.count']
| order by _time desc
```

Who minted tokens for one audience: `| where type == 'ai.kilo.sts.token.issued' | mv-expand
audience = ['data.attributes.audiences'] | where audience == 'usage-ingest' | summarize mints =
count() by bin(_time, 5m), workload = tostring(['data.attributes.workload'])`.

## Checkpoints and verification

- Hourly (`0 * * * *`): the registry's heads are serialised as
  `{ schemaVersion, time, streams: [{ stream, seq, hash }] }`, signed with the Ed25519 key inside
  `SignerDO`, and written to `checkpoints/<ISO hour>.json` together with `keyId` and `signature`.
  The private key is generated in the Durable Object, kept in its storage as PKCS#8, and never
  returned by an RPC method. The checkpoint is written create-only; a repeated run in the same hour
  finds the existing file and accepts it only when its signature equals the new one (Ed25519 is
  deterministic, so unchanged heads sign identically). The next regular hourly run signs a new
  hour and cannot repair a missed hour. Do not replay prior invocations or rewrite checkpoints.
  A run that cannot write its checkpoint fails, and the verifier admits the failure as one
  continuous episode: its first miss pages (`could not write the hourly checkpoint`, naming the
  hour key), later failures of the same run only log, and a successful fresh checkpoint deletes
  the episode so the next new miss pages again. The verifier ignores an outcome from an older
  scheduled hour after a newer outcome; the older outcome cannot reopen or clear paging state.
- The public key set is served at `GET /.well-known/audit-checkpoint-keys.json`
  (`https://audit-relay.kiloapps.io/.well-known/audit-checkpoint-keys.json`). `kid` is the RFC 7638
  thumbprint of the JWK.
- `VerifierDO` owns verification. A cron only starts a pass; the pass then walks the archive in
  bounded slices, one per Durable Object alarm, with a per-stream cursor saved between slices. A
  slice reads at most 1,000 objects and stops after the object that passes 64 MiB decompressed
  (each object is one R2 `GET`, a gunzip, a schema parse and a SHA-256, so CPU follows bytes), so
  it stays inside the alarm's 30 s CPU and 10,000-subrequest limits, and the next alarm follows at
  once. Each slice reads the registry heads and walks a stream only up to its head, so objects
  archived during a pass belong to the next one. A cron that finds its pass still running re-arms
  a missing alarm.
- Daily (`30 3 * * *`): the pass first requires a signed checkpoint no older than 2 hours; a
  newer-than-anchor checkpoint missing because the hourly job stopped would otherwise let the pass
  re-verify the old anchor and report success, so it fails with `checkpoint_stale` and pages. It
  then anchors on the last checkpoint a daily pass verified (the genesis
  hash before the first one) and lists each stream with `startAfter` that checkpoint's position, so
  it reads only what was archived since. Both the anchor and the newest checkpoint must carry a
  valid signature under the published key, and every stream's chain must land on the newest
  checkpoint's `{ seq, hash }` at an object boundary. Only when every stream verified does the pass
  record the newest checkpoint as the next anchor; a failure leaves the anchor where it was, so the
  next day repeats the same range and pages again.
- Monthly (`0 4 1 * *`): a full pass from the genesis hash of every stream, covering the objects the
  daily pass trusts through its anchor, with the same newest-checkpoint check. The daily cron pages
  while no full pass has completed for 35 days.
- A slice counts itself as failed before it walks and clears the count when it saves progress, so
  a slice that throws or that the runtime kills (CPU limit, eviction) is counted; the next slice
  retries (a minute later after a throw, at the runtime's alarm retry after a kill), and the fifth
  consecutive unfinished slice ends the pass with `archive_read`. A mismatch, a failed signature, an unreadable or
  missing object, a stream in the checkpoint but not the registry, or an archive that ends short of
  the registry head ends the pass and pages `AUDIT_RELAY_SLACK_WEBHOOK_PAGE`. The text begins with
  `bot: ` and carries only the reason, stream name, sequence and key, then the pass's next step and
  runbook section. Each kind's last result is kept in the verifier's storage as its record. A
  failure pages once for the reason it names; a different reason is a different action and pages
  again, and a completed pass closes the episode with one resolution. A full pass that stays
  overdue pages once (not once per daily cron) until it completes and resolves.

## Bindings and configuration

| Binding | Value |
|---|---|
| `AUDIT_STREAM` | `StreamDO`, one instance per stream |
| `AUDIT_REGISTRY` | `RegistryDO`, the stream index (one key per stream head) the checkpoint and verify jobs read |
| `AUDIT_SIGNER` | `SignerDO`, holder of the checkpoint signing key |
| `AUDIT_VERIFIER` | `VerifierDO`, the daily and full verification passes and the verified anchor |
| `AUDIT_ARCHIVE` | R2 `kilo-audit-archive` (staging `kilo-audit-archive-staging`), bound with `"jurisdiction": "eu"` because the buckets are created in the EU jurisdiction; the local binding is miniflare's simulated bucket and has none |
| `STS` | service `sts` (`sts-staging`), entrypoint `SecretsBroker`, `props.caller` = `audit-relay` in every environment (each STS deployment serves one environment) |
| Queue consumer | `kilo-audit` → DLQ `kilo-audit-dlq`, `kilo-audit-uts` → DLQ `kilo-audit-uts-dlq` and `kilo-audit-migration-proxy` → DLQ `kilo-audit-migration-proxy-dlq` (staging `kilo-audit-staging` / `kilo-audit-staging-dlq`, `kilo-audit-uts-staging` / `kilo-audit-uts-staging-dlq`, `kilo-audit-migration-proxy-staging` / `kilo-audit-migration-proxy-staging-dlq`) |
| `AXIOM_DATASET` | `kilo-audit` (staging `kilo-audit-staging`, local `kilo-audit-local`) |
| `AXIOM_URL` | `https://api.axiom.co` |
| `AUDIT_ENVIRONMENT` | `production` / `staging` / `local` |

Observability is logs only (`observability.traces.enabled: false`, every environment): a trace
records each outbound fetch with its full URL
(https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/), and the
Slack paging webhook URL is itself the secret, in the path, where `redact_query_string` cannot
reach it. Workers Logs and Logpush stay on; they carry the Worker's own log lines, none of which
includes a URL it fetched. Keep traces off while the Worker fetches a secret URL.

Retries are bounded: `max_retries: 24` with `retry_delay: 60`; a gap retry waits 30 s and an
archive failure 60 s doubling to 15 minutes, each consuming one retry. A message that exhausts
them lands in the DLQ (above), whose consumer has `max_retries: 100` with `retry_delay: 900`.

The STS queue's consumer (`kilo-audit`, and `kilo-audit-staging`) runs with
`max_concurrency: 1`: one active delivery at a time. This reduces overtaking but does not prevent
gap retries or DLQ traffic: Cloudflare Queues does not guarantee publish order. With several
consumers, later batches of a stream overtook an earlier one that was still archiving: each
gap-retried every 30 s, the retries kept the consumers scaled out, and the stream fell further
behind until batches reached the DLQ (the retry spiral of 2026-11-28, at `max_concurrency: 6`).
STS relays each object's rows every 30 s rather than every 5 s, so it sends fewer, larger
messages. `RELAY_DELAY_MS` (`services/sts/src/constants.ts`) must not return to 5 s while
`max_concurrency` is 1.

Within a delivery the handler (`src/queue.ts`) applies different streams concurrently and
offers each stream's messages to its StreamDO one at a time, in the order the delivery carries
them, exactly as the serial handler did: nothing is sorted, so a later batch that arrives first
gap-retries as before, and each message costs the same I/O as before (one StreamDO call with its
R2 write, registry call, storage commit and inline Axiom ingest). With `max_batch_size: 10` a
single consumer can apply up to ten distinct streams at once; ten messages of one stream still
run one after another. A delivery ends only when its slowest stream finishes, so one slow stream
(an Axiom timeout, or a catch-up holding its StreamDO) still holds back the next
delivery for every stream. Running streams together also means up to ten decoded batches and
StreamDO calls in flight at once, and pages from several streams can go out in the same moment.
It does not repair a gap already in the DLQ.
Each message keeps its own ack or retry. If a StreamDO call throws, the handler lets the other
streams settle before propagating the error; Queues retries only the unsettled messages.

Within a stream, inline Axiom ingest gives up after 3 s (`AXIOM_INGEST_TIMEOUT_MS`), marks the
stream failing, and leaves its rows to the alarm. A catch-up stops starting new rows after
about 5 s (`HOT_COPY_DRAIN_BUDGET_MS`) and re-arms. A page sent
inside the stream's lock has one 5 s deadline (`PAGE_DEADLINE_MS`, secret read included; its
webhook post gives up after `SLACK_PAGE_TIMEOUT_MS`, 3 s) and is logged as undelivered. The UTS and migration-proxy queues use the same per-delivery handler and keep
`max_concurrency: 6`.

**Rollout.** The deploy workflow deploys this Worker and STS in parallel in one run, so the
overlap with STS still relaying every 5 s lasts only until the STS deploy job finishes. That is
acceptable: for those minutes one consumer can fall behind, but one active delivery at a time
does not feed the overtaking spiral, and the backlog drains once STS relays every 30 s, where at
6 consumers the spiral kept growing until batches dead-lettered. The deploy matrix does not fail
fast and does not undo a successful audit-relay deploy: if the STS deploy fails after audit-relay
deployed, recover at once: re-run the STS deploy job, or restore `max_concurrency: 6` (apply and
verify the queue consumer setting) until STS deploys at 30 s.

**Rollback.** Revert audit-relay's concurrency first, and confirm that the queue consumer
setting changed (a Worker version rollback does not change queue consumer settings; a
`wrangler deploy` of the reverted config does), then STS's delay. Neither change goes back by
itself: STS's 5 s relay with one consumer is the saturated pairing, and going back to 5 s at all
needs verified consumer headroom (service time per message against the arrival rate) or lower
producer load first.

Reverting only per-stream parallelism restores serial processing within each delivery without
changing queue settings or the STS delay.

### Internal Durable Objects

`StreamDO`, `RegistryDO`, `SignerDO` and `VerifierDO` are internal, and so is the Worker itself: no other Worker may bind `audit-relay`, `audit-relay-staging` or `audit-relay-local` as a service, a Durable Object `script_name`, a workflow, a tail consumer, a dispatch outbound or a migration/export transfer source. No other Worker may consume or dead-letter into the `kilo-audit*` queues, or bind a `kilo-audit-archive*` bucket. Their methods (`SignerDO.sign`, stream appends) skip the queue path that checks batch contiguity and archives every batch. A foreign archive writer could pre-write a key that the 400-day lock then keeps. `services/sts/test/repo/worker-configs.test.ts` scans every Wrangler config in the repository and fails on any of these. It requires `"jurisdiction": "eu"` on the production and staging archive bindings, and requires this Worker to deploy exactly those three names.

<a id="on-call-runbook"></a>
## On-call runbook

Every page from this Worker carries the action it needs and links one section below with the exact
runbook link (`https://github.com/Kilo-Org/cloud/blob/main/services/audit-relay/README.md#<anchor>`).
Read the page first: it names the stream, the sequence range or key, and the reason, never an event
payload. Then follow the linked section and its "Done when" check.

- Do not post test messages to the paging webhook. A page's delivery is verified by an observed
  real page, and a missing one by `audit_relay.page_undelivered` or `audit_relay.page_failed`.
- Do not delete Durable Object storage or archive objects to clear a page. Every recovery here is a
  re-send by the producing service or a configuration fix; a rewritten archive object fails
  verification.
- On-call never writes production bytes. Start with the read-only check the page links, then hand
  every restore or replay to the owning producing service or to Anaconda security. The relay's own
  retries and the producer's own relay are the only automatic re-senders.
- A stream pages once per episode. If it is still broken it stays quiet until it recovers and
  pages one resolution, so an old page is not proof the stream is fixed.
- Live logs: `pnpm exec wrangler tail audit-relay --format json` (production) or
  `audit-relay-staging` (staging). The events named below are the evidence for each step.

| Page | Start at |
|---|---|
| `sequence ... has waited` / `sequence ... has been missing` / `pending custody holds` | [A stream is behind a gap](#on-call-runbook-gap) |
| `pending seq a..b cannot be archived` / `pending seq a..b has failed to archive` | [Pending custody](#on-call-runbook-custody) |
| `the Axiom hot copy is failing` / `parked seq a..b` | [Axiom hot copy](#on-call-runbook-hot-copy) |
| `archive objects missing, undecodable or changed` / `could not archive a batch` / `disagrees with the archive` | [Archive integrity](#on-call-runbook-archive) |
| `gave up on message(s)` | [Dead letters](#on-call-runbook-dead-letter) |
| `could not write the hourly checkpoint` / `chain verification failed` / `full chain verification has not completed` | [Checkpoints and verification](#on-call-runbook-verification) |
| `... episode ... is over` / `passed again` / `completed again` | [Episode resolved](#on-call-runbook-resolution) |

<a id="on-call-runbook-gap"></a>
### A stream is behind a gap

A stream archives in sequence order, so `head.seq + 1` must arrive before later batches can be
archived; those later batches wait in pending custody, and the paged range is the difference.

1. Read only. Find what the archive already holds for the stream. The R2 bucket is `kilo-audit-archive`
   (staging `kilo-audit-archive-staging`, EU jurisdiction); the highest `streams/<stream>/<toSeq>`
   object is the head, and the missing range is `head.seq + 1` up to the lowest held `fromSeq` the
   page names. The bucket dashboard shows the objects; `pnpm exec wrangler r2 bucket info
   kilo-audit-archive -J eu` confirms the bucket itself.
2. Verify the authorized producer from the queue ownership configuration and confirm the missing
   range before asking that producer to re-send it: `sts:<env>:...` → `kilo-audit`,
   `uts:<env>:...` → `kilo-audit-uts`, `migration-proxy:<env>:...` → `kilo-audit-migration-proxy`.
   STS keeps relayed rows for 7 days and re-sends every row above its watermark on its next alarm,
   so a batch whose send threw is already being retried there. If a dead letter is involved,
   follow the [dead-letter runbook](#on-call-runbook-dead-letter) before requesting a resend.
3. If the queue itself is backed up, check the consumer is attached and draining rather than
   changing the relay: `pnpm exec wrangler queues info kilo-audit` (and `kilo-audit-uts`,
   `kilo-audit-migration-proxy`, with `-staging` in staging).

**Done when** the logs show `audit_relay.batch_archived` for the missing range (or
`audit_relay.pending_drained` for a held row) and `audit_relay.pending_cleared` once custody is
empty. The episode then pages one resolution. If the producer cannot re-send, escalate to that
service's owner with the stream, the missing range and the object keys either side of it.

<a id="on-call-runbook-custody"></a>
### Pending custody

Custody holds out-of-order batches in the stream's StreamDO. The page names the range or, for the
cap warning, the row and byte counts.

1. For `pending custody holds ...%`, find the missing range as in [A stream is behind a
   gap](#on-call-runbook-gap); past 100 % of either cap a new out-of-order batch takes the gap
   retry path and can dead-letter, so this is time-critical.
2. For `cannot be archived (<reason>)` the stream has **stopped** draining that row on purpose: its
   bytes are kept and no retry will drop them. Read only: compare the held range with its archive
   object (the page names the range; list `streams/<stream>/`) and record both. Do not rewrite,
   delete or re-send either side. Escalate a `content`, `corrupt` or `archive_conflict` result to
   the audit-relay owners and Anaconda security with the stream, range and both objects; a
   `payload` or `undecodable` row is a producer bug, and that producer's owner re-sends the correct
   batch.
3. For `has failed to archive ... with backoff` check the R2 bucket's state and the Worker logs for
   `audit_relay.pending_retry`; the row retries on its own (30 s doubling to 15 minutes) and needs
   no action once R2 answers.

**Done when** the logs show `audit_relay.pending_drained` for the row and
`audit_relay.pending_cleared` for the stream. The stopped stream resumes only on new evidence or an
operator fix; do not delete the row to unblock it.

<a id="on-call-runbook-hot-copy"></a>
### Axiom hot copy

Axiom is the hot, queryable copy; the archive is already complete, so no evidence is lost while the
hot copy is behind. The page names the failure reason (`axiom_unavailable`, `axiom_refused`,
`axiom_rejected`, `secrets_denied`, `secrets_unavailable`, `archive_unavailable`).

1. For `axiom_refused`, `axiom_rejected` or `secrets_denied`: check the dataset `kilo-audit`
   (staging `kilo-audit-staging`) exists with 90-day retention, and that Infisical folder
   `/workloads/audit-relay` still lists `AUDIT_RELAY_AXIOM_TOKEN` with ingest-only access to it.
   Never print the value. The STS policy in the same folder grants the workload the secret.
2. For `axiom_unavailable`, check Axiom's status and the Worker's own egress; the stream retries
   with backoff (30 s doubling to 15 minutes) and skips new inline ingests while it is failing.
3. For a `parked seq a..b` page, the row's payload was rejected while later rows were delivered.
   Read only: confirm the archived range. The producing service's owner re-ingests it after the
   schema or payload fix is released; on-call never writes Axiom directly, and nothing in the relay
   will deliver that row.

**Done when** the logs show `audit_relay.batch_archived` with `hotCopy: "delivered"` (or an
`audit_relay.hot_copy_recovered` line) and the events for the range are queryable in Axiom. A
recovery is logged, never paged.

<a id="on-call-runbook-archive"></a>
### Archive integrity

The archive is the evidence store and is create-only with a 400-day lock rule, so these pages are
about loss or tampering, not about a retry.

1. `archive objects missing, undecodable or changed under the relay`: the page names the range and
   the running total. Read only: record the stream, range and object key; do not rewrite or delete
   the object. Escalate to Anaconda security and the audit-relay owners, who restore it from the
   copy of the archive kept outside the Cloudflare account.
2. `could not archive a batch at seq N (archive_conflict)`: a second writer stored an object for
   that range. Read only: identify the other writer (another Worker version, a manual write, or a
   foreign binding) and escalate to its owner to stop it; do not re-send anything yourself. The
   internal Durable Objects are not bindable by other Workers.
3. `received seq a..b again and it disagrees with the archive`: a producer re-sent different
   content for an archived range. The archived object stays authoritative and is never overwritten;
   escalate the re-sent range to that producing service's owner, who stops the wrong sender and
   re-sends the correct range.

**Done when** the object is restored byte-for-byte and the next daily verification pass completes
(`audit_relay.verification_completed`). The hot copy stays parked for a row whose archive object
was replaced; that range is re-sendable once the object is restored.

<a id="on-call-runbook-dead-letter"></a>
### Dead letters

A dead-letter page names the queue, reason, attempts and storage outcome. It shows the stream and
range only for a batch allowed by that queue and includes the object key only when R2 holds the
exact bytes under `dead-letter/<stream or unknown>/<enqueue time>-<message id>.gz`.

1. Read only: preserve any retained copies and open an incident with the audit-relay owners. Use
   the page time, queue, reason and storage outcome to locate the delivery. Do not replay, copy,
   disclose, delete or rewrite any retained bytes. R2 retention proves custody, not authenticity
   or permission to re-send.
2. Refused, undecodable, conflicting or unproven copies are evidence to preserve, never replay
   material. Do not infer a producer from a claimed stream name.
3. Before a range can be re-sent, the audit-relay owners must independently verify the authorized
   producer from queue ownership configuration and confirm the range is missing and recoverable
   against authoritative producer records and relay state. Only the verified producer may then
   re-send the confirmed range.

**Done when** the audit-relay owners have recorded the disposition. For a recovered range, confirm
`audit_relay.dead_letter_recovered` or `audit_relay.batch_archived` and that the stream's head
passes the range (`audit_relay.pending_drained` and `audit_relay.pending_cleared` if applicable).

<a id="on-call-runbook-verification"></a>
### Checkpoints and verification

The hourly job signs a checkpoint of every stream head; the daily pass verifies what was archived
since the last verified checkpoint, and the monthly full pass verifies from genesis. A failure
pages once for the reason it names and keeps the anchor where it was.

1. `could not write the hourly checkpoint <hour key>`: read only — check the SignerDO's health and
   the `checkpoints/` prefix in R2, and hand the failing hour to the audit-relay owners. The next
   regular run signs a new hour and cannot repair the missed hour. Do not replay prior invocations
   or rewrite checkpoints. A new `audit_relay.checkpoint` for a later hour is the recovery signal
   for the hourly job, not proof that the missing hour was repaired. One page covers the whole
   continuous failing run.
2. `chain verification failed (<reason>)`: the page names the stream and the object or checkpoint.
   Read only: inspect the named object and compare it with the off-account copy
   ([Archive integrity](#on-call-runbook-archive)). If it changed, security and the audit-relay
   owners restore it; the owning deployment fixes a checkpoint signature. Then re-run the pass,
   which is read-only.
3. `full chain verification has not completed for N days`: start the full pass now (the monthly
   cron runs `VerifierDO.startPass('full')`; the daily cron only starts `daily`).

**Done when** `audit_relay.verification_completed` names the pass and its target checkpoint, and
the verifier's stored result for that kind is `completed`. A confirmed failure page gets a
resolution unless a newer failure of the same kind makes it obsolete.

<a id="on-call-runbook-resolution"></a>
### Episode resolved

A gap resolution reports the head sequence, no held row, and no known gap. A verifier recovery
reports `<kind> chain verification passed again` or `full chain verification completed again`.

**Done when** the next hourly checkpoint lists the stream at the head sequence the page names (for
a gap episode), or the verifier's stored result names the newest checkpoint (for a verification
episode). No further action is needed; a recovery that needs no confirmation is logged, not paged.

## Merge gate: production prerequisites

**Complete and verify these before merging.** The merge to `main` is the first production deploy:
a green main CI run starts Deploy to Production, which deploys every changed Worker, this one
included. Do each step for production and for staging. `wrangler` is the workspace pin
(`pnpm exec wrangler` from this directory).

Pending custody adds no new prerequisite: the `pending:` rows live in the object's existing
SQLite-backed store, with no migration tag, binding or setting. Its rollback floor is different,
though: a build older than this change cannot drain held rows (see Pending custody), so roll back
only to a build that does, or roll forward.

Steps 1 and 2 are required for the Worker to work at all: without the queues the deploy fails, and
without the EU bucket and its lock rules the archive is missing or not immutable. Steps 3, 4 and 5
are required for full function. Without the Axiom dataset and token, or while STS does not serve
the policy (step 5), every batch is still archived and checkpointed, but each stream records a
stream-wide hot-copy failure and owes its rows to Axiom until the token can be read (about 3.5 MB
of owed rows per stream per day). Without the Slack webhook, every page fails and only the
`audit_relay.page_failed` log line remains.

1. **Queues and the DLQs** with a 14-day message retention (the consumer attachment comes from
   `wrangler.jsonc`). STS starts sending audit events within 5 minutes of its own deploy, and UTS
   within 5 seconds of its identity store being bound, either of which can come before this
   Worker's; a message older than the retention is dropped and its stream stalls behind a gap, so
   merge this Worker within the retention:

   ```sh
   for queue in kilo-audit kilo-audit-dlq kilo-audit-staging kilo-audit-staging-dlq \
     kilo-audit-uts kilo-audit-uts-dlq kilo-audit-uts-staging kilo-audit-uts-staging-dlq \
     kilo-audit-migration-proxy kilo-audit-migration-proxy-dlq \
     kilo-audit-migration-proxy-staging kilo-audit-migration-proxy-staging-dlq; do
     pnpm exec wrangler queues create "$queue"
     pnpm exec wrangler queues update "$queue" --message-retention-period-secs 1209600
   done
   ```

   Verify: `pnpm exec wrangler queues info kilo-audit` (and the other eleven) prints the queue, and
   the Queues API shows `message_retention_period: 1209600` for each.

2. **R2 bucket in the EU jurisdiction with lock rules** on the archive, the checkpoints and the
   dead letters: 400 days in production, 1 day in staging (staging holds test data only):

   ```sh
   lock() { # bucket, retention in days, rule-name suffix
     pnpm exec wrangler r2 bucket create "$1" -J eu
     for rule in archive:streams/ checkpoints:checkpoints/ dead-letter:dead-letter/; do
       pnpm exec wrangler r2 bucket lock add "$1" "${rule%%:*}-$3" "${rule#*:}" \
         --retention-days "$2" -J eu
     done
   }
   lock kilo-audit-archive 400 400-days
   lock kilo-audit-archive-staging 1 1-day
   ```

   Verify: `pnpm exec wrangler r2 bucket info kilo-audit-archive -J eu` shows the bucket,
   `pnpm exec wrangler r2 bucket lock list kilo-audit-archive -J eu` lists exactly the three rules
   at 400 days (staging: at 1 day), and `wrangler deploy --dry-run` shows
   `kilo-audit-archive (eu)` for the binding.
   The copy of each checkpoint outside the Cloudflare account, which keeps the proof past the lock
   rule, is a separate task owned by Anaconda security.

3. **Axiom dataset and ingest token** (full function): create the dataset `kilo-audit` (staging
   `kilo-audit-staging`) with 90-day retention, and an Axiom API token with ingest-only access to
   it. Store the token in Infisical project `kilo`, environment `production` (resp. `staging`),
   folder `/workloads/audit-relay`, as `AUDIT_RELAY_AXIOM_TOKEN` (design 4.2).

   Verify: in Axiom the token's permissions list only ingest on that one dataset; in Infisical the
   folder lists the secret name (never print the value). After the deploy, the first batch logs
   `audit_relay.batch_archived` with `hotCopy: "delivered"` and its events appear in the dataset.

4. **Slack paging webhook** (full function): an incoming webhook for the channel `#kilo-on-call`,
   stored in the same Infisical folder as `AUDIT_RELAY_SLACK_WEBHOOK_PAGE`.

   Verify with no test post: Infisical lists the name only (never read the value), and no test
   message goes to `#kilo-on-call`. Delivery is confirmed by an observed real actionable page. If
   an expected page is missing, inspect both failure events, `audit_relay.page_undelivered` and
   `audit_relay.page_failed`, on the serving Worker; it logs no positive delivery. With no page
   attempt, delivery is unverified. Separately approved staging tests go only to a non-on-call
   channel or DM through that destination's own webhook, and this runbook posts none.

5. **STS policy**: `services/sts/policy/audit-relay.yaml`, shipped with the STS broker, grants the
   workload `audit-relay` exactly these two secrets in every environment. `props.caller` is
   `audit-relay` in every environment block, so the serving STS deployment's environment must
   match `AUDIT_ENVIRONMENT`. Until STS serves that policy, secret reads are denied: batches are
   still archived, and the hot copy is owed as in step 3.

   Verify: the policy file names `audit-relay`, its three environments and the two secrets, and
   the STS deployment that the merge produces includes it.

6. **DNS**: the `custom_domain` route creates `audit-relay.kiloapps.io`
   (`audit-relay-staging.kiloapps.io` for staging) on deploy.

   Verify after the deploy: `curl https://audit-relay.kiloapps.io/.well-known/audit-checkpoint-keys.json`
   returns one Ed25519 key. If the key set has to live at a different origin, change the route and
   update the recorded key-set URL.

These prerequisites are what make the sinks immutable: without the lock rules, a rewritten archive
object would pass verification, and without an ingest-only Axiom token, a compromised Worker could
read the hot copy.

## Local development and tests

```sh
cp .dev.vars.example .dev.vars   # fill AUDIT_RELAY_LOCAL_SECRETS
pnpm dev                        # wrangler dev --env local
```

In `local` the Worker reads both secrets from `AUDIT_RELAY_LOCAL_SECRETS` (a JSON object) instead of
STS. A local run has no `sts-local` to call (it needs a manager identity and Infisical access), so
this override stays; the gate is `AUDIT_ENVIRONMENT === 'local'`, which no deployed environment
sets.

```sh
pnpm test        # vitest-pool-workers
pnpm typecheck
pnpm lint
```

The suite covers in-order delivery, concurrent application across streams, a stream's messages
offered in delivery order (an archive object a stale head missed is recovered, and a mixed
delivery acks, keeps and retries each message on its own), isolation when one stream throws,
duplicates (matching, a matching suffix, forged content, an unaligned range), out-of-order pending
custody (hold and ack, drain once the gap fills, an identical reoffer, a divergent same-key retry,
overlapping held rows, eviction and restart, the row and byte caps, an archive conflict and an
undecodable row that stop the stream, the missing-sequence page with no new traffic, and the cap
warning), fallback paging after an interruption, cooldown as the missing sequence moves, partial
head progress across dead-letter retries, and the gap-free settle window. It covers silent close
without a stale resend, adoption of a legacy page on the first repair or custody hold, and one
successful retry of a failed resolution. It also covers the
partial-overlap trim, a held row that disagrees with the archive kept and paged, an Axiom outage
that acks every archived batch and delivers it from the alarm (paging the start after two failed
runs, logging the recovery without a page, and nothing for a second failure inside the hour), an
ingest that times out after 3 s counted as unavailable, a hot-copy catch-up that stops starting new
rows after about 5 s and re-arms, a batch that arrives during it answered before the rest of the
backlog, a slow rejected row still probed with the next row and parked with no stream-wide failure,
a hung paging webhook given up after 3 s and logged, a page Slack rejects retried after the retry
window and never repeated once delivered, sporadic failures that page nothing, a rejected row
parked once a later row is delivered, a missing dataset and a
payload every row fails that keep all rows owed and deliver them once fixed, 60 unreadable rows
parked without starving the row behind them and paged at once and then once a summary is due, a
stream's later dead letters not offered behind a gap, a backlog spread over several deliveries
drained from custody in one alarm, the short and long dead-letter retry delays, two streams' dead
letters archived in one parallel pass, a dead
letter that cannot be stored at its final delivery, an owed row re-ingested from the archive and never
from a forged redelivery, Axiom status classification, create-only writes with the same, a
different and an undecodable object, dead-lettered batches that archive themselves once the cause
is gone, a batch still behind a gap retried and paged once an hour at its final delivery, a
dead letter that disagrees with the archive, an undecodable main-queue body kept and paged, a
failed dead-letter write retried, a failed dead-letter write held in backup custody and written
once R2 recovers (with a transient failure that keeps the row, a duplicate handoff, a different
body for the same key, a restart that re-arms its wake, a full store that keeps the message
unacked at its final delivery, a 101st delivery acked only with its bytes held, a key that holds
other bytes parked and paged once, a retained row whose bytes changed parked and never
acknowledged, due rows written behind more than a wake of earlier keys still backing off, a stuck
row logged once without a page, a held-back page still owed after a restart, and a key that
already holds the same bytes released), a final delivery onto a key holding other bytes of the
same length acked only once custody holds its exact bytes and left unacked when custody is full,
a waiting retry onto such a key unchanged, a final delivery settled and logged when R2 and both
StreamDO calls fail, the
archive retry delay, checkpoint signing verified with the
published key, the bounded chain walk (object and byte budgets, `startAfter` the anchor, a
checkpoint inside an object or with another hash, an archive short of the head), killed slices
that fail their pass, and one verifier scenario across slices: the first daily pass from genesis,
a daily pass that reads only the objects above its anchor, a full pass that finds tampering below
the anchor, tampering above the anchor that keeps the anchor in place, a forged checkpoint, and the
35-day full-pass page (once, not once per daily cron). The test config sets
`AUDIT_VERIFY_SLICE_OBJECTS` to 2 so every pass resumes from its cursor. Axiom and Slack are
recorded and answered by a stubbed `fetch`. `test/page.test.ts` holds every page to its next step,
its runbook link and the 3 s bound, and fails when a linked anchor is missing from this README.
