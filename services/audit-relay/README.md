# Audit relay

The relay copies audit batches from Cloudflare Queues into a locked R2 archive and an Axiom hot copy. Producers commit their own audit rows and retry sending until their queue accepts a batch. The relay does not ask producers to resend, modify their watermarks, or repair sequences.

## Delivery

1. Decode the bounded gzip envelope and verify that the stream and events belong to the queue's producer.
2. Conditionally create `streams/<stream>/batches/<first>-<last>-<sha256>.gz` in R2. The sequence fields are fixed-width decimal; the hash identifies the canonical batch content. A batch that arrives twice has one archive object. Existing objects are not rewritten, and batches do not wait for preceding sequences.
3. Send each original event to Axiom with its CloudEvent `id` and `_time` from the event timestamp. Normally ack only once Axiom confirms all events in the batch.

There is no Durable Object call on the delivery path. Cloudflare scales queue consumers independently, and each invocation works on at most eight messages concurrently. The dead-letter queue runs the same writer. R2 or Axiom failures leave messages unacked for the queue's normal retry policy. Invalid envelopes or cross-producer messages go to create-only `dead-letter/unknown/` custody instead of either sink; those messages are acked only after custody is confirmed. Legacy messages retain their raw bytes, but C4 refusals retain only metadata. None of these delivery paths pages.

On the last DLQ delivery, if the R2 write still fails the relay preserves the exact bytes before acking: an exact create-only write under the dead-letter key, else a durable StreamDO backup row that the shared alarm later flushes to R2. Only when neither proves custody does it ack with a distinct `audit_relay.batch_delivery_lost` log. If R2 retention is confirmed and only Axiom fails, the relay logs `audit_relay.dead_letter_axiom_owed` and acks: R2 is the source of record for any later, separately approved Axiom re-ingest. A redelivery whose content digest differs from the receipt already acked for its `(stream, fromSeq, toSeq)` range is quarantined as `ack_conflict` without folding the watermark or replacing the original receipt.

**R2 is authoritative.** The EU archive bucket's lock prevents writes from replacing or deleting existing evidence during the retention period. Production retains archive objects for 400 days. Archive identity is per batch, not per sequence: batches that overlap but contain different ranges or content can each have an object. Hourly signed checkpoints and chain verification are retired. Existing archive objects and checkpoints stay untouched. The historical public-key endpoint only reads an already-published key for old checkpoints; it never signs or generates a key.

Audit stream environments are `production` and `development`. Queues with the `-local` suffix carry `development`, the environment used for local development.

**Axiom is at-least-once.** An R2 match does not prove Axiom accepted a previous attempt, and the Axiom ingest API does not enforce event-ID uniqueness. A timeout or partial receipt can lead to another ingest of the same event. Use its `id` to deduplicate before computing counts, sums, or percentiles. For counts of distinct events, `dcount(id)` gives a distinct estimate; for replay-sensitive latencies, select the earliest ingestion of each `id` before aggregating. Use R2 when exact evidence is required.

For example, count unique events per type and time bin, keeping the earliest ingestion of each ID:

```apl
['kilo-audit']
| summarize arg_min(firstIngest=_sysTime, eventTime=_time, eventType=type) by id
| summarize events=count() by bin(eventTime, 5m), eventType
```

## Hourly hole check

Once an hour, the relay lists R2 object **keys only**, by stream. It remembers its coverage and rechecks missing intervals so an earlier batch arriving late closes a hole. The check does not fetch event bodies, wait for a producer, rewrite an archive object, or advance an audit stream. Legacy archive keys seed the verified historical prefix at cutover.

- A sequence range absent from the archive for at least one hour logs `audit_relay.sequence_hole` with its stream, range, and age. Absence is not proof that no copy exists elsewhere.
- A range still absent after a completed recheck at least 24 hours later can page, at most one successful delivery per stream per day. If the final targeted LIST exhausts its budget, or confirmed partial coverage cannot be recorded at the split limit, the page is marked `unconfirmed (recheck incomplete)`. The relay logs `audit_relay.sequence_hole_page` and whether Slack accepted it. A failed send does not start the cooldown; the next hourly check can try again. No other condition pages.
- A late arrival can close or shrink a hole. Recovery is not paged.
- At 256 tracked ranges the forward scan pauses before the next new range and continues once space opens. Splits keep both fragments at their original age without evicting another range. At 4,096 tracked ranges a split leaves the original range intact until space opens; coverage that shrinks or closes a range is still recorded.
- A missing tail has no later sequence to establish a hole, so this check cannot detect it.
- `AUDIT_LEGACY_FLOOR_OVERRIDES` is a JSON map of stream to its last pre-cutover sequence. It only raises that stream's floor, and the raised floor persists in Durable Object storage. Set it once for a stream whose legacy writer never archived its final sequences; never use it to hide a hole after direct writes began.

<a id="on-call-runbook-gap"></a>

### On-call: an archive sequence hole has persisted for 24 hours

1. **Preserve the evidence.** Record the stream, missing range, and first observation time from the page. List the keys on either side of the range in the archive bucket. Do not fetch retained payloads.
2. **Open an incident with the producing service and audit-relay owners.** Include the archive-key metadata and read-only primary queue/DLQ backlog and consumer status. Check for ordinary delivery in progress before concluding that the producer or the queue lost anything.
3. **Do not replay, rewrite, delete, or disclose retained bytes.** A retained object is evidence, not authorization to resend. The relay never uses the historical `dead-letter/` prefix as a delivery source.

The check stops reporting the missing range once archived batches cover it. Check archive metadata or the next hourly result; a Slack resolution is not sent. Escalate a gap that remains open rather than changing configuration or removing data to clear it.

## Rollout and old custody

New queue deliveries never enter custody. The existing Durable Object alarm drains previously acknowledged rows through the new writer and removes a pending row only after both sinks succeed. It also completes previously owed Axiom copies and previously accepted dead-letter backup writes using their recorded data. This is a one-way drain, not a replay of retained dead-letter objects. Check the migration logs and leave the existing Durable Object binding in service until that drain is proven complete. Keep all historical archive objects and bucket-lock rules.

Removing the legacy drain class or bindings is a separate change. Before doing so:

1. Inventory the stream names from the legacy R2 keys (the numeric `.json.gz` objects directly under each stream prefix; exclude the `batches/` subdirectory). Also account for custody-only actors: an actor can have accepted a batch before any R2 key existed for its stream.
2. Require a zero `audit_relay.legacy_drained` line for every legacy stream. Compare this query with that inventory; quiet logs or a sweep alone are not proof of a drain:

   ```apl
   ['cloudflare-logpush']
   | where ScriptName == 'audit-relay'
   | project Logs
   | mv-expand Logs
   | extend event = parse_json(tostring(Logs.Message[0]))
   | where tostring(event.event) == 'audit_relay.legacy_drained' and toint(event.count) == 0
   | summarize lastDrain = max(_time) by stream = tostring(event.stream)
   ```

3. Require that no legacy-format R2 object has been written for 24 hours. Preserve any parked or otherwise retained custody that is still a unique copy. If the inventory or evidence is incomplete, retain the class and its storage.

After deployment, watch backlog depth and oldest-message age on the primary queues and DLQs. Local load proof uses simulated R2 and Axiom and does not establish production headroom.

Once direct writes begin, roll forward rather than rollback to the old ordered consumer: it would not see batches already acknowledged into the new archive keys.

## Credential issuance receipts

The relay accepts `ai.kilo.user_credential.issued` only from its dedicated C4 queues. It checks the exact producer and deployment, source, stream, system actor, and bounded receipt labels. Web can submit an encoded audit batch to `POST /v1/credential-issuance/batches` using `Content-Type: application/gzip` and a Web STS service token for audience `audit-relay` and scope `audit-relay:credential-issuance.publish`. HTTP 202 proves only queue acceptance. The sender keeps its durable outbox rows pending until acceptance, with the same event UUIDs on retry. Web ingress rebuilds the queue message after validation, and R2 stores only the validated receipts' canonical JSON in gzip. A refused C4 delivery retains only refusal metadata, including when a malformed batch carries a C4 marker on a legacy queue.

| Relay deployment | Queue name stem (append `-web` or `-uts` before the suffix) | Suffix | Receipt environment |
|---|---|---|---|
| Production | `kilo-audit-credential-issuance` | — | `production` |
| Local | `kilo-audit-credential-issuance` | `-local` | `development` |

Each queue has its own `-dlq`. The stream is `credential-issuance:<environment>:<producer>`; the event source is `kilo:credential-issuance:<environment>`. Neither the STS nor the existing UTS audit queue carries these receipts. The relay alone binds `CREDENTIAL_ISSUANCE_WEB_QUEUE`; no UTS sender is enrolled here.

`CREDENTIAL_ISSUANCE_RECEIPTS` defaults to `false` in every manifest environment. Hosted queues and sender grants are not configured by this change. To enroll a producer in a separate reviewed rollout, provision the exact primary queue and DLQ first. Add that pair as consumers to its relay environment, with the same settings as that environment's existing UTS audit queue and DLQ. For Web only, add `CREDENTIAL_ISSUANCE_WEB_QUEUE` pointing to the Web primary and grant the publish scope only to the exact Web workload and attested Vercel environment (not generic preview); verify denial before enabling ingress. For UTS, authorize only its exact named deployment to send to its own primary. Keep the existing archive and hot-copy bindings pinned.

Reconcile the outbox high-water mark and exact sequence coverage in R2, and the event UUID sets after hot-copy deduplication. A replay of the same batch is one immutable archive object; the hot copy is at-least-once and must be deduplicated on the original event `id`. A hole scan alone cannot prove a missing tail. On rollback, pause the affected outbox enrollment and close Web admission if affected; keep the existing consumers, DLQs and archive intact to drain accepted receipts.

## Production paging rollback

Use the [pinned Worker deployment workflow](../../.github/workflows/worker-version-deploy.yml)
with `audit-relay` version `20965d66-3279-4c01-82a0-4883ead86290`. It uses `SECRETS_SOURCE=sts`
and reads the canonical paging name. Current releases do not use a selector. Do not deploy an
older version that reads the non-production paging name. This does not replace the archive and
custody constraints above.

## Infisical EU audit export (IMP-04)

The `10 * * * *` cron exports the EU Infisical organization audit log into the same WORM bucket and
the `kilo-audit` dataset. It is off until the read-only token exists:

1. In the EU Infisical project create an organization-scoped, read-only token with access to
   **Audit Logs** only. Do not grant secret or config reads.
2. Store it as `INFISICAL_EU_AUDIT_READ_TOKEN` in the environment's `/workloads/audit-relay`
   path. The policy `services/sts/policy/audit-relay.yaml` grants the name; while the value is
   absent the scheduled run logs `infisical_audit.export_skipped` and writes nothing. Once a run
   has exported, a missing or empty value fails every run (`token_missing`, `token_empty`), so the
   cron alert fires instead of the export stopping silently.
3. Confirm the bucket-lock rule covers the `infisical-audit/` prefix before enabling the
   exporter. The production bucket lock is bucket-wide today; if it is ever narrowed to
   `streams/` and `dead-letter/`, add `infisical-audit/` to the rule in the same change.
4. No deploy is needed after the value lands: the `*/5` refresher publishes it within 10 minutes
   and the next `10 * * * *` run starts exporting.

Each run writes the previous complete UTC hour as
`infisical-audit/hourly/<YYYY-MM-DDTHH>-<sha256>.jsonl.gz`, and reconciles the two most recent
closed UTC days as 24 exact parts under `infisical-audit/daily/<YYYY-MM-DD>/hour-HH-<sha256>.jsonl.gz`
plus one `manifest-<sha256>.json` listing each part key, event count and digest. The run holds one
hour in memory at a time; a day is never merged into a large object. Keys carry the SHA-256 of
their body (the manifest's own digest) and the write is create-only, so a retry writes nothing and
can never rewrite an object. The checkpoint lives in the `AUDIT_REGISTRY` Durable Object, records
each part's exact key/digest and the last Axiom-delivered digest, and advances only after both the
R2 write and the Axiom receipt; a failed post retries the same part on the next run and an
unchanged part is never re-ingested.

A window that can never export (a row that fails validation, events Axiom rejects with 400, 413
or 422, a slice too large at the one-minute floor) or that stays out of budget after two
deferrals becomes a durable gap: later windows keep exporting, the delivered boundary stays
pinned before the gap, and every run reports `incomplete` until an operator replays it.

The archives strip the raw user agent, actor email, username and permission blocks, expiry
fields, and every event-metadata field except `environment`, `secretPath`, `secretKey` and
`secretVersion`. Axiom receives the sanitized events as CloudEvents/OCSF envelopes whose `id` is
the Infisical log id, so a retried window dedupes at query time.

Rollback and pause: set `INFISICAL_AUDIT_EXPORT_ENABLED` to `"false"` in the environment's `vars`
and deploy. The cron stays registered and the run logs `infisical_audit.export_skipped`; no cursor
moves, so re-enabling resumes from the same window.

Verify after provisioning:

The window log lines are Worker logs, so they live in `cloudflare-logpush` with the same parsed
shape as the drain query above:

```apl
['cloudflare-logpush']
| where ScriptName == 'audit-relay'
| project Logs
| mv-expand Logs
| extend event = parse_json(tostring(Logs.Message[0]))
| where tostring(event.event) == 'infisical_audit.window_exported'
| summarize windows = count(), last = max(_time) by window = tostring(event.window)
```

The exported events are in `kilo-audit` as `ai.kilo.infisical.audit_log`. In R2 (dashboard or
`wrangler r2 object list`), `infisical-audit/hourly/`, `infisical-audit/daily/` and the resumable
`infisical-audit/daily-parts/` gain objects as windows complete.

## Configuration and local checks

Production and local development bind separate queues, DLQs, log datasets and R2 buckets. STS supplies the ingest credential and the one on-call webhook; keep Worker traces disabled because tracing an outgoing webhook would record its secret URL. Do not send a test message to the live paging hook.

`wrangler.jsonc` is authoritative for queue names and settings. Queue and archive ownership are checked by the STS worker-config tests. Preserve the EU bucket binding, its locks for both stream and dead-letter objects, and the queue retention during rollout. Local checks use isolated R2 and a synthetic Axiom response.

```sh
pnpm test
pnpm typecheck
pnpm lint
```
