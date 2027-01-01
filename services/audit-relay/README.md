# Audit relay

The relay copies audit batches from Cloudflare Queues into a locked R2 archive and an Axiom hot copy. Producers commit their own audit rows and retry sending until their queue accepts a batch. The relay does not ask producers to resend, modify their watermarks, or repair sequences.

## Delivery

1. Decode the bounded gzip envelope and verify that the stream and events belong to the queue's producer.
2. Conditionally create `streams/<stream>/batches/<first>-<last>-<sha256>.gz` in R2. The sequence fields are fixed-width decimal; the hash identifies the canonical batch content. A batch that arrives twice has one archive object. Existing objects are not rewritten, and batches do not wait for preceding sequences.
3. Send each original event to Axiom with its CloudEvent `id` and `_time` from the event timestamp. Normally ack only once Axiom confirms all events in the batch.

Delivery does call a Durable Object: before acking, each invocation persists every succeeded batch's ack receipt in one RegistryDO RPC. A final-DLQ delivery whose R2 custody write fails can also admit a durable StreamDO backup row. Cloudflare still scales queue consumers independently, and each invocation works on at most ten messages concurrently. The dead-letter queue runs the same writer. R2 or Axiom failures leave messages unacked for the queue's normal retry policy. Invalid envelopes or cross-producer messages go to create-only `dead-letter/unknown/` custody instead of either sink; those messages are acked only after custody is confirmed. Legacy messages retain their raw bytes, but C4 (credential-issuance) and internal-read-proxy refusals retain only metadata. None of these delivery paths pages.

On the last DLQ delivery, if the R2 write still fails the relay preserves the validated batch as gzip-compressed canonical JSON before acking: an exact create-only write under the dead-letter key, else a durable StreamDO backup row that the shared alarm later flushes to R2. Credential-issuance and internal-read-proxy deliveries preserve only refusal metadata `{queue, reason}`, never payload or wire bytes. A refused or undecodable body whose `dead-letter/unknown/` write also fails is held the same way in the shared unknown-stream backup. Only when neither proves custody does it ack with a distinct `audit_relay.batch_delivery_lost` log. If R2 retention is confirmed and only Axiom fails, the relay logs `audit_relay.dead_letter_axiom_owed` and acks: R2 is the source of record for any later, separately approved Axiom re-ingest. A redelivery whose content digest differs from the receipt already acked for its `(stream, fromSeq, toSeq)` range is quarantined as `ack_conflict` without folding the watermark or replacing the original receipt; sensitive queues retain only refusal metadata.

**R2 is authoritative.** The EU archive bucket's lock prevents writes from replacing or deleting existing evidence during the retention period. Production retains archive objects for 400 days. Archive identity is per batch, not per sequence: batches that overlap but contain different ranges or content can each have an object. Hourly signed checkpoints and chain verification are retired. Existing archive objects and checkpoints stay untouched. The historical public-key endpoint only reads an already-published key for old checkpoints; it never signs or generates a key.

Retained Durable Object custody of raw payloads — dead-letter backup active and conflict rows, and legacy `pending:`/`pending_parked:` envelopes — expires after the same 400-day window measured from its immutable intake timestamp. Expired rows are purged from Durable Object storage with their counters and index entries; this path never deletes or rewrites R2 objects and logs only metadata, never payload bytes.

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
- The verifier retains each stream's persisted pre-cutover floor across deploys. Sequences at or below that floor do not count as holes.

<a id="on-call-runbook-gap"></a>

### On-call: an archive sequence hole has persisted for 24 hours

1. **Preserve the evidence.** Record the stream, missing range, and first observation time from the page. List the keys on either side of the range in the archive bucket. Do not fetch retained payloads.
2. **Open an incident with the producing service and audit-relay owners.** Include the archive-key metadata and read-only primary queue/DLQ backlog and consumer status. Check for ordinary delivery in progress before concluding that the producer or the queue lost anything.
3. **Do not replay, rewrite, delete, or disclose retained bytes.** A retained object is evidence, not authorization to resend. The relay never uses the historical `dead-letter/` prefix as a delivery source.

The check stops reporting the missing range once archived batches cover it. Check archive metadata or the next hourly result; a Slack resolution is not sent. Escalate a gap that remains open rather than changing configuration or removing data to clear it.

## Rollout and old custody

Ordinary queue deliveries never enter legacy `pending:`/`pending_parked:` custody. A final-DLQ delivery whose R2 custody write fails can still admit a durable StreamDO backup row, as described under Delivery. The existing Durable Object alarm drains previously acknowledged rows through the new writer and removes a pending row only after both sinks succeed. It also completes previously owed Axiom copies and previously accepted dead-letter backup writes using their recorded data. This is a one-way drain, not a replay of retained dead-letter objects. Check the migration logs and leave the existing Durable Object binding in service until that drain is proven complete. Keep all historical archive objects and bucket-lock rules.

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

3. Require that no legacy-format R2 object has been written for 24 hours. Preserve any parked or otherwise retained custody that is still a unique copy until its 400-day Durable Object retention expiry. If the inventory or evidence is incomplete, retain the class and its storage.

After deployment, watch backlog depth and oldest-message age on the primary queues and DLQs. Local load proof uses simulated R2 and Axiom and does not establish production headroom.

Once direct writes begin, roll forward rather than rollback to the old ordered consumer: it would not see batches already acknowledged into the new archive keys.

## Credential issuance receipts

The relay accepts `ai.kilo.user_credential.issued` only from its dedicated C4
queues. It checks the exact producer and deployment, source, stream, system actor, and bounded
receipt labels. R2 stores only the validated receipts' canonical JSON in gzip. Refused C4
deliveries retain only refusal metadata.

Hosted C4 queues are not configured.

| Relay deployment | Queue name stem (append `-web` or `-uts` before the suffix) | Suffix | Receipt environment |
|---|---|---|---|
| Production | `kilo-audit-credential-issuance` | — | `production` |
| Local | `kilo-audit-credential-issuance` | `-local` | `development` |

Each queue has its own `-dlq`. The stream is `credential-issuance:<environment>:<producer>`;
the event source is `kilo:credential-issuance:<environment>`. Neither the STS nor the existing UTS
audit queue carries these receipts.

Reconcile the outbox high-water mark and exact sequence coverage in R2, and the event UUID sets
after hot-copy deduplication. A replay of the same batch is one immutable archive object; the hot
copy is at-least-once and must be deduplicated on the original event `id`. A hole scan alone cannot
prove a missing tail. On rollback, pause the affected producer; keep the existing consumers, DLQs
and archive intact to drain accepted receipts.

## Production paging rollback

Use the [pinned Worker deployment workflow](../../.github/workflows/worker-version-deploy.yml)
with `audit-relay` version `20965d66-3279-4c01-82a0-4883ead86290`. It reads the canonical paging
name. Current releases do not use a selector. Do not deploy an
older version that reads the non-production paging name. This does not replace the archive and
custody constraints above.

## Infisical EU audit export (IMP-04)

The `10 * * * *` cron exports the EU Infisical organization audit log into the same WORM bucket and
the `kilo-audit` dataset. It holds no stored Infisical credential: each run exchanges a Cloudflare
Workers OIDC token for a short-lived Infisical access token. STS grants no Infisical secret to
`audit-relay`.

1. The Worker declares the `oidc_tokens` binding `INFISICAL_AUDIT_OIDC` and the plain var
   `INFISICAL_AUDIT_IDENTITY_ID` in `wrangler.jsonc`. The token comes from the Cloudflare Workers
   OIDC issuer of account `<ACCOUNT_ID>` (read the exact issuer and JWKS URL in the Cloudflare
   dashboard), its subject names Worker `<WORKER_ID>`, and its claims include
   `execution: "deployed"`.
2. In the EU Infisical organization the machine identity `audit-relay-infisical-audit-reader`
   holds the custom org role `audit-log-reader`, which grants `audit-logs: read` only. Do not grant
   secret, config, or project access.
3. The identity uses JWT Auth bound to the Workers OIDC issuer and JWKS, the subject
   `<WORKER_ID>`, the configured audience, and the claim `execution: "deployed"`, with a 15 minute
   access-token TTL. Preview and local executions therefore cannot log in.
4. Each run calls `getToken()` once, logs in at `/api/v1/auth/jwt-auth/login`, and uses the
   access token for every window of that run. Production never falls back to a stored token. A
   missing binding or identity id, or a failed exchange, fails the run with
   `infisical_audit.export_failed` and an `oidc_*` detail (`oidc_binding_missing`,
   `oidc_identity_missing`, `oidc_get_token_failed`, or a login failure), and writes nothing, so
   the cron alert fires.
5. Confirm the bucket-lock rule covers the `infisical-audit/` prefix before enabling the
   exporter. The production bucket lock is bucket-wide today; if it is ever narrowed to
   `streams/` and `dead-letter/`, add `infisical-audit/` to the rule in the same change.

Each run writes the previous complete UTC hour. A normal hour is one object at
`infisical-audit/hourly/<YYYY-MM-DDTHH>-<sha256>.jsonl.gz`. A dense hour (one whose whole-hour
fetch fails permanently or exhausts the run budget) switches to 5-minute slices archived at
`infisical-audit/hourly-slices/<YYYY-MM-DDTHH>/<MM>-<sha256>.jsonl.gz` and finalizes as an hour
manifest at `infisical-audit/hourly/<YYYY-MM-DDTHH>-manifest-<sha256>.json` listing the slice keys
and gaps. The exporter also reconciles the two most recent closed UTC days as 24 exact hourly parts
under `infisical-audit/daily/<YYYY-MM-DD>/hour-HH-<sha256>.jsonl.gz` plus one
`manifest-<sha256>.json` listing each part key, event count and digest. A dense daily hour uses the
same slice fallback, archiving 5-minute slices at
`infisical-audit/daily/<YYYY-MM-DD>/hour-HH-slice-<MM>-<sha256>.jsonl.gz` and an hour manifest at
`infisical-audit/daily/<YYYY-MM-DD>/hour-HH-manifest-<sha256>.json`. The run holds one hour or
slice in memory at a time; a day is never merged into a large object. Keys carry the SHA-256 of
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
and deploy. The cron stays registered and the run returns a skipped `disabled` result without
logging `infisical_audit.export_skipped` (that line is logged only for a missing or empty token
before anchoring); no cursor moves, so re-enabling resumes from the same window.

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
`wrangler r2 object list`), `infisical-audit/hourly/`, `infisical-audit/hourly-slices/` and
`infisical-audit/daily/` gain objects as windows complete. Resumable progress lives in the
`AUDIT_REGISTRY` Durable Object cursor, not under an R2 prefix.

## Configuration and local checks

Production and local development bind separate queues, DLQs, log datasets and R2 buckets. STS supplies the ingest credential and the one on-call webhook; keep Worker traces disabled because tracing an outgoing webhook would record its secret URL. Do not send a test message to the live paging hook.

`wrangler.jsonc` is authoritative for queue names and settings. Queue and archive ownership are checked by the STS worker-config tests. Preserve the EU bucket binding, its locks for both stream and dead-letter objects, and the queue retention during rollout. Local checks use isolated R2 and a synthetic Axiom response.

```sh
pnpm test
pnpm typecheck
pnpm lint
```
