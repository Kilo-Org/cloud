# Cloud Agent Local Debugging

Use this guide when a local Cloud Agent flow stalls, a sandbox behaves unexpectedly, or the browser UI does not match the worker state. The goal is to correlate one session across the Worker log, the sandbox container, the wrapper log file, and Kilo CLI logs.

## Log Locations

- Worker, Durable Object, router, queue, stream, ingest, callback, and sandbox-control logs are emitted by Wrangler and normally land in `dev/logs/cloud-agent-next.log`.
- The control wrapper runs inside the sandbox container. Its durable debug log is `/opt/kilo-cloud/logs/kilocode-control-wrapper.log` (`CONTROL_WRAPPER_LOG_PATH`, configured through `WRAPPER_LOG_PATH`). Sandboxes started before this path was introduced still write `/tmp/kilocode-control-wrapper.log`.
- Kilo CLI logs inside the sandbox live under `/tmp/kilo-worktrees/<home>/.local/share/kilo/log/*.log`.
- Kilo v2 uses the runtime's actual home, commonly `/home/<id>/.local/share/kilo2/log/opencode.log`.
  `/root/.local/share/kilo2/log/opencode.log` can contain only the version probe;
  do not mistake it for the running session's log.
- The wrapper uploads its log and worktree Kilo v1/v2 logs every 30 seconds and on shutdown. Wrangler shows matching R2 upload traffic.
- `restore-session` logs print to wrapper stderr and are also mirrored into the wrapper log file, so import/restore traces survive sandbox-side debugging.

## First Triage

1. Capture the user-visible Kilo session ID (`ses_*`) and the Cloud Agent session ID (`workspace_*`).
2. Search the Worker log for the ID and walk forward from preparation or queue acknowledgement. If you only have `ses_*`, capture the associated `workspace_*` from that log block; use it for sandbox lookup.
3. If the Worker shows wrapper handoff or `session.ready`, inspect the sandbox wrapper log immediately.
4. If the wrapper reports Kilo server/session issues, inspect the Kilo CLI log in the same container.

Useful Worker-log landmarks include:

- `Queueing cloud-agent message through Durable Object`
- `Queued message event persisted and pending flush scheduled`
- `Pending session message flush attempt starting`
- `Workspace warmth probe completed`
- `Wrapper session readiness completed`
- `Wrapper ingest WebSocket accepted`
- `Client stream WebSocket accepted for setup`
- `Session message terminalized`
- `Runtime credential proxy request failed` (`logTag: runtime_proxy_request_failed`): one record per failed Kilo credential-proxy request. `rejectionStage: route` with `pathShape` means the facade has no allowlist entry for that path and answered 404 without an upstream call. When Kilo v2 then cannot load its model catalog, the run fails with `failure_reason = model_catalog_unavailable` (platform) and the user sees "The Kilo model catalog could not be loaded". For a 401 or 403 upstream status, `upstreamErrorCode` and `upstreamErrorExcerpt` name the provider's error code and a redacted message prefix. For a 429, `upstreamErrorCode` names the provider error, and `upstreamErrorExcerpt` is one fixed label from a short closed table (`tokens per minute limit`, `requests per minute limit`, `quota exceeded`, `provider overloaded`, `concurrency limit`) when the structured provider message or code matches. The provider message text itself is never logged; an unrecognized message leaves only the code and headers.
- `Container egress WebSocket attempt` (`logTag: container_egress_websocket_attempt`): one record per container outbound request with `Upgrade: websocket`, written after the handshake. It carries the destination `host` only (never a path, query, header or body), `method`, `status`, `durationMs` and `threw`. A platform egress record for an upgrade with no matching Worker record means the request never reached the `ContainersOutbound` handler. `threw: true` with `status: 0` means the handler ran and the send failed without an HTTP response.

## Worker Logs

From the repo root:

```bash
# Inspect local Worker / DO / Wrangler logs.
# Use Read or Grep tooling when working as an agent; this shell example is for humans.
tail -f dev/logs/cloud-agent-next.log
```

Common correlations:

- `ses_*` appears in prepare/import/session logs.
- `workspace_*` appears in Worker routing, WebSocket, sandbox, and callback logs.
- `msg_*` is the durable message identity to follow across queueing, flush, wrapper delivery, and terminalization.

When a session stalls, look for this sequence:

1. Queue acknowledgement.
2. Pending flush start.
3. Sandbox allocation / wrapper bootstrap.
4. Wrapper ingest connection.
5. Kilo events and terminalization.

A gap between two adjacent stages usually identifies the subsystem to inspect next.

## Find the Sandbox Container

List local sandbox containers and their proxy siblings:

```bash
docker ps --format '{{.ID}} {{.Names}} {{.Image}} {{.Status}}'
```

Cloudflare container sandboxes usually include `SandboxContainers` in the synthesized name and run an image built from `Dockerfile.containers.runtime-free`, then download the selected CLI and wrapper. Docker container names are synthesized, so when several sandboxes are running, confirm the primary container by finding the control wrapper process (`kilocode-control-plane-wrapper.js`) or the `workspace_*` session's route in the Worker log.

To inspect one candidate:

```bash
docker exec <container-id> ls /tmp
```

To match one candidate to a specific Cloud Agent session:

```bash
docker exec <container-id> sh -c 'ps -eo pid,args | grep -F kilocode-control-plane-wrapper.js'
```

To terminate that local sandbox, kill the matched primary container and its `-proxy` sibling when present, then re-list containers to confirm both disappeared:

```bash
docker kill <primary-container-id> <proxy-container-id>
docker ps --format '{{.ID}} {{.Names}} {{.Image}} {{.Status}}'
```

## Read Wrapper Logs Inside the Sandbox

The control wrapper writes one log file under `/opt/kilo-cloud/logs`:

```bash
docker exec <container-id> sh -c 'ls -t /opt/kilo-cloud/logs/kilocode-control-wrapper*.log 2>/dev/null'
docker exec <container-id> sh -c 'tail -n 200 /opt/kilo-cloud/logs/kilocode-control-wrapper.log'
```

High-value wrapper landmarks:

- `session/ready received`
- `bootstrap workspace plan`
- `bootstrap fresh session using empty import`
- `bootstrap snapshot restore starting`
- `restore-session: snapshot metadata validated`
- `restore-session: kilo import finished`
- `post-bootstrap kilo session lookup begin`
- `post-bootstrap kilo session lookup end`
- `session/ready complete`
- `ingest WS connected`
- `sending complete event`

For stuck import/debugging, confirm all of these:

- import input source (`provided` vs `downloaded`)
- expected Kilo session ID vs snapshot `info.id`
- import exit code
- `HOME` and workspace path used by import
- post-import `getSession()` result

## Read Kilo CLI Logs Inside the Sandbox

```bash
docker exec <container-id> sh -c 'ls -t /tmp/kilo-worktrees/*/.local/share/kilo/log/*.log 2>/dev/null'
docker exec <container-id> sh -c 'ls -t /tmp/kilo-worktrees/*/.local/share/kilo/log/*.log 2>/dev/null | head -n 1 | xargs -r cat'
```

Use Kilo CLI logs when:

- the wrapper reached Kilo runtime startup but no useful Kilo events arrive
- session import succeeded but Kilo lookup or job startup behaves unexpectedly
- model/provider/plugin behavior needs confirmation

## Wrapper Process Stdout/Stderr

Some failures occur before the wrapper log file becomes useful. The sandbox process list and per-process artifacts can help:

```bash
docker exec <container-id> ps -eo pid,args
docker exec <container-id> ls /tmp/session-*
```

Cloudflare sandbox session directories often contain process stdout/stderr artifacts such as `proc_*.log`. Copy or inspect those when wrapper startup fails before normal ingestion begins.

## Copy Sandbox Logs Locally

For longer inspection, copy logs out of the container:

```bash
docker cp <container-id>:/opt/kilo-cloud/logs/kilocode-control-wrapper.log /tmp/cloud-agent-wrapper.log
```

Kilo database or WAL files can also be copied when investigating persistence visibility, but do this only for local debugging and avoid treating copied state as authoritative after the container continues running.

## Control-plane Diagnostics

Control-plane sessions upload a bounded wrapper/Kilo file archive plus JSON records from the current wrapper: `wrapper.lifecycle`, `session.execution`, `control.workload`, `control.upload`, and `control.request` for worktree deletion only (`worktree.prepareDeletion`, `worktree.delete`, with `stage`, `worktreeId`, and `sessionCount`). Those records exclude prompts, assistant/tool content, raw errors, credentials, and URLs. The file archive can contain prompts and code. `session.sync` and `accepted_reconciliation` are from the replaced wrapper and are not emitted.

The process is `kilocode-control-plane-wrapper.js`, started by `kilocode-control-plane-supervisor.sh`. Its log file is `/opt/kilo-cloud/logs/kilocode-control-wrapper.log` (`CONTROL_WRAPPER_LOG_PATH`). The wrapper uploads JSON batches to the existing R2 bucket every five seconds and when a batch fills.

Cold agent board reads emit `control.request` records with `boardRead`: `startup_retry`, `recovered`, `unsupported`, `readiness_failed`, or `retry_failed`. An abort while reading the first HTTP 400 error type emits `initial_discriminator_aborted`. Repeated reads served from the cached unavailable result emit `unsupported`. Warm reads do not emit these records. After a new batch is stored, the Worker logs these outcomes with `logTag: agent_board_startup`. It logs only the outcome, elapsed time, validated session ID, and authorized sandbox ID. In Axiom, count the Worker records by `boardRead`. Buffer pressure or abrupt shutdown before upload can lose records.

An expired quiet drain (the turn settles as `completion_quiet_drain`) emits one `session.execution` record with `status` `ok`, `timeout`, `error`, or `unavailable`. An `ok` record also carries the bounded counts `runningJobs`, `shellJobs`, `subagentJobs`, `sessionsInTree`, `waits`, and `atLimit`. After a new batch is stored, the Worker logs these records with `logTag: quiet_drain_inventory`, the turn's `sessionId`, `kiloSessionId`, `messageId`, optional `attemptId`, and the authorized `sandboxId`. In Axiom, count the `completion_quiet_drain` background kinds from these records. Buffer pressure or abrupt shutdown before upload can lose records.

The same file uploader includes the wrapper log and native logs in one `files.tar.gz` archive.
It scans `.local/share/kilo/log` and `.local/share/kilo2/log` beneath each runtime home.
Homes can use `/home/<home>` or the older `/tmp/kilo-worktrees/<home>` layout.
Archive paths retain the home name and native log path. The wrapper log keeps its existing archive name.
Uploads run every 30 seconds and during shutdown after the JSON flush. R2 keys are:

```text
logs/control/<sandboxId>/<allocationId>/<wrapperInstanceId>/<batchId>.json
logs/control/<sandboxId>/<allocationId>/<wrapperInstanceId>/files.tar.gz
```

File capture limits are 1 MiB per file, 4 MiB total retained content, and 64 source files.
The wrapper log has priority. Native logs follow in newest-modified order.
Large files retain complete lines from their tail, with a `[TRUNCATED: ...]` marker.
Oversized individual lines are discarded. `TRUNCATED.txt` reports files omitted by the total size or file-count limit.
These limits leave space for tar headers and gzip overhead beneath the existing 8 MiB upload cap.

The existing output redactor removes recognized credential fields, auth headers, cookies, URL credentials, and all URL queries, including signatures.
It also remembers known wrapper launch secrets before the wrapper removes them from its environment.
Redaction precedes final size trimming. Only redacted copies enter the private temporary archive directory; capture does not change source logs.
Symlinks and files outside the log directories are excluded. Missing or unreadable logs do not prevent other files from uploading.
Logs can still contain prompts and code; credential redaction is not content anonymization.

Upload retry, timeout, abort, and finalization behavior stays unchanged. Capture does not change turn results or native drain timing.
The separate legacy v1 `logs.tar.gz` uploader remains unchanged.

`sandboxId` is the logical SandboxControl ID, not the `workspace_*` session ID or physical provider allocation name. Use Worker logs to correlate these IDs. Each allocation/wrapper has separate immutable batches; sort them by the batch `sequence` and record `timestamp`, not the random batch ID. Check `droppedRecords` and `droppedTerminalRecords` for buffer overflow or rejected diagnostic records.

For a `no_progress` or `execution_limit` outcome, find the `session.execution` record with `phase=deadline_expired`. The native session supervisor emits it for every expired Kilo execution, including unrouted and subagent work. It records `reason`, `nativeRuntimeId` and the expired `kiloSessionId`, plus `sessionId` and `rootKiloSessionId` when the execution belongs to a routed chat. `no_progress` means 20 minutes passed without real assistant or tool progress; a silent running tool does not hold that clock, and only waits on the user pause it. `execution_limit` is the separate 12-hour wall-clock cap, counted from the start of the run; follow-up messages that Kilo queues into the run do not restart it. If Kilo was retrying the model request when `no_progress` expired, the routed turn fails as that assistant failure (for example `assistantReason=rate_limited`) instead of `no_progress`, or as `provider_unavailable` when the retry text is not recognized; the `deadline_expired` record still says `no_progress`. The wrapper no longer reads native message parts before a deadline, so there is no last-tool or `phase=freshness` probe evidence; use the Kilo CLI log in the file archive for tool detail.

`control.workload` records are per `scopeId`, so count distinct scopes to see whether the allocation was shared. `cpuUsageUsec`, `cpuThrottledUsec`, `cpuThrottleCount`, `ioReadBytes`, and `ioWriteBytes` are cumulative cgroup counters: compare consecutive samples from the same scope. Stats sample every 30 seconds, plus sooner (at most once per 10 seconds) when a throttle or memory-event counter increases or the group first crosses 90% of its memory cap (the pressure signal releases only below 80%), so consecutive samples may be farther apart than the old one-second cadence. `toolCpuUsageUsec`, `serverCpuUsageUsec`, `toolIoReadBytes`, and `toolIoWriteBytes` separate the tools subgroup from the Kilo server; they do not identify one command when several run together. `memoryMaxEvents` counts attempts to cross the memory limit and can rise without an OOM kill. `anonBytes`, `fileBytes`, and `shmemBytes` are the group `memory.stat` split, and `toolCurrentBytes`/`serverCurrentBytes` (with peaks) attribute the total to the tools subgroup or the Kilo server, so a full headroom can be traced to page cache from tool or Docker storage I/O (`file`) versus process memory (`anon`). Per-subgroup `toolAnonBytes`/`toolFileBytes`/`toolShmemBytes` and `server*` equivalents come from each subgroup's `memory.stat`. `*FileBytes` includes shmem; without swap only the rest is reclaimable. Memory a direct Kilo child allocates before the sweep moves it into tools stays charged to the server. A `workloadPhase: "protection"` record per scope reports the server's `memory.min` (`serverMinBytes`), or `phase: "failed"` when the kernel refused it. `wrapper.lifecycle` `kilo_memory_hold_started`/`kilo_memory_hold_ended` mark a hang restart held while the workload reclaimed at its cap, with `currentBytes`, `aggregateMaxBytes`, `memoryMaxEvents`, and on end `memoryHoldOutcome` and `elapsedMs`. `pressureAvailable` reports whether the kernel exposes `memory.pressure` (PSI); when it is false, rely on `memory.events` and `memory.stat`. A `health_probe_false` restart logs the latest snapshot for that runtime's own scope under the restart line's `workload` key, and a hang restart after an expired memory hold fails the turn as `sandbox_out_of_memory`. The Worker `container_launch_identity` diagnostic joins the physical allocation reference and sandbox name to Cloudflare's 64-character `containerInstanceId`, which can be queried in Cloudflare's historical Containers metrics. These counters show resource activity or contention, not useful tool progress.

List and download these JSON batches and the overwriteable `files.tar.gz` object from R2 using local tooling and the key prefix above. Each wrapper incarnation keeps one file archive; later uploads replace it. Uploaded objects remain available after the container disappears, subject to the bucket's retention policy.

Worker/DO diagnostics remain in Cloudflare logs/Axiom, not these wrapper archives. Upload result markers on wrapper stderr distinguish HTTP rejection, network failure, timeout, and acceptance. An upload-only grant expires four hours after allocation launch and is not renewed; runtime credential revocation does not revoke it. Grant expiry does not delete archives. R2 retention remains governed by external bucket policy, not the session/report cleanup jobs.

Uploads are best effort: an abrupt kill or network failure can lose unuploaded records. The buffer holds 512 records and each batch holds up to 128 records or 256 KiB. A recorded WebSocket send is a local handoff, not proof that a session DO applied the event; correlate it with the Worker forwarding and durable message-transition logs.

### Shared-worktree Lifecycle

`worktreeId` identifies the shared checkout and chat group; `sessionId` is the Cloud Agent chat ID and `kiloSessionId` is the Kilo session ID. Worker `worktree_chat_*` events cover admission, progress, reconciliation, settlement, and the result, correlating the source and resulting chats with the existing worktree. Their durations are phase-local; a reconciliation-pending result describes required recovery, while the separate reconciliation and settlement records report persistence outcomes. Wrapper attachment does not receive an explicit worktree ID, so join its chat IDs with Worker records rather than treating a credential `scopeId` or directory as the worktree identity.

Worker `worktree_ownership` records distinguish `exclusive`, `shared`, and `unresolved` decisions and identify the evidence used. Unresolved ownership is not proof of sharing or permission to destroy a sandbox. `worktree_cleanup_location` confirms resources cleaned at one runtime location; it is not overall deletion completion. Only `worktree_deletion` with `result=completed` or `result=replayed` confirms the complete deletion request. `worktree_deletion_retry` reports the scheduled sweep's batch: `due`, `completed`, `pending` and `failed` counts, plus one `result=failed` record with `worktreeId` and error class for a resumed deletion that hit a hard failure.

### Sandbox DO Owner Modules

`SandboxControlV2` (`src/control-plane/sandbox/sandbox-do.ts`) keeps the RPC entry points, the serial queue and the wiring. The flows live in owner modules of plain functions in the same folder. Each module owns its state. Other modules reach it through the owners record that the constructor builds, and `platform.ts` gives them the sandbox ID, the timers, the serial queue and the allocation events.

A Sandbox DO record written on the serial queue, in the alarm, in `fetch`, in a WebSocket handler or during start carries `tags.sandboxId` (with `tags.source: SandboxControlV2`). A direct RPC read outside the queue has no log context. The records such a read can write name the sandbox in a `sandboxId` field instead: `preview_tunnel_admission`, `runtime_proxy_origin_unverified` and `session_sync_lease_advance_failed`. Many other records, on the queue or not, also have the field. To find all records of one sandbox, filter on either `tags.sandboxId` or `sandboxId`.

To go from a log line to the code, search the folder for the `diagnosticEvent` value or the message text. The table names the modules that emit each event; some events come from more than one module, for example a snapshot restore from the launch and from the wrapper's report.

| Module | Owns | Diagnostic events and messages |
|---|---|---|
| `allocation-events.ts`, `allocation-store.ts`, `allocation.ts` | The allocation row, its transitions and effects | `allocation_transition`, `native_startup_exhausted`, `runtime_startup_exhausted`, `retained_workspace_release_schedule_failed` |
| `provider-pin.ts`, `provider-runtime.ts` | The provider pin, the provider binding, lease renewal, provider stop | `lease_renewal_failed`, `stop_origin` |
| `launch.ts`, `snapshot-start.ts` | One container launch, snapshot starts and their retry | `container_launch_identity`, `create_failed`, `launch_interrupted`, `provider_launch_reconciliation_failed`, `snapshot_launch`, `snapshot_launch_failed`, `snapshot_launch_retry`, `snapshot_restore_attempt_finished`, `snapshot_start`, `snapshot_start_blocked`, `workspace_snapshot_launch`, `workspace_snapshot_restore` |
| `wrapper-link.ts` | Wrapper socket admission, hello and socket attachments | `hello_admission`, `preview_tunnel_admission` |
| `wrapper-frames.ts` | Frames from the wrapper and the hello fan-out | `Control-plane prepare failed`, `Control-plane workspace ready`, `cloud_wakeup_rejected`, `cloud_wakeup_request_failed`, `command_failure_noted`, `provider_admission_cleanup_failed`, `sandbox_v1_inventory_reconciled`, `sandbox_v1_process_exited`, `sandbox_v1_runtime_outdated`, `snapshot_restore_attempt_finished`, `workspace_snapshot_capability`, `workspace_snapshot_restore` |
| `control-requests.ts` | Pending control requests and uploads to the wrapper | (none; timeouts surface to the caller) |
| `routes.ts`, `route-prepare.ts` | Session routes, `session.prepare` and delivery | `route_attempt`, `route_progress`, `route_ready`, `route_failed`, `route_prepare_refused`, `allocation_stopped`, `sandbox_v1_chat_pin_conflict`, `MCP materialization failed before session.prepare`, `Materialized session.prepare secrets` |
| `route-credentials.ts` | Route grants, scope handles, credential renewal and retry, workspace Git signing | `session.prepare dispatch failed`, `session.prepare frame materialization failed`, `Control-plane scope handle maintenance` |
| `sandbox-do.ts` | Commit signing admission, credential admission, adoption, session release | `cloud_agent_git_commit_sign_denied`, `runtime_proxy_origin_unverified`, `runtime_startup_failed`, `sandbox_v1_adopt_refused`, `sandbox_v1_workspace_adopted`, `retained_workspace_release_schedule_failed` |
| `session-peers.ts` | Session DO peers, notifications, Session Sync leases, review publication | `session_sync_lease_advance_failed`, `session_sync_lease_bind_deadline`, `Sandbox notification retry`, `Sandbox notification loss`, `GitHub review publication *` |
| `status-sockets.ts` | Status sockets and their snapshots | `Sandbox status recheck failed` |
| `workspace-snapshot.ts` | Workspace snapshot eligibility, capture and selection | `workspace_snapshot_*` |
| `sandbox-alarm.ts`, `storage-init.ts` | The alarm order and backoff, storage start | `sandbox_alarm_obligation_failed`, `workspace_snapshot_schedule` |
| `workspace-prepare.ts` | Sandbox v1 prepare and wake | `sandbox_v1_prepare_started`, `sandbox_v1_prepare_finished`, `sandbox_v1_prepare_failed`, `sandbox_v1_prepare_error`, `sandbox_v1_prepare_refused`, `sandbox_v1_layers_required`, `workspace_credential_expired` |
| `workspace-lease.ts` | Sandbox v1 compute admission and its lease | `sandbox_v1_compute_refused`, `sandbox_v1_compute_stop_requested`, `lease_renewal_failed` |
| `workspace-stop.ts` | Sandbox v1 stop, reconnect and idle stop | `sandbox_v1_stop_requested`, `sandbox_v1_stop_capture_failed`, `sandbox_v1_reconnect_disk_unverified` |
| `workspace-teardown.ts` | Sandbox v1 delete, worktree deletion, the retained-disk release and its reset notice | `sandbox_v1_workspace_delete_started`, `sandbox_v1_workspace_delete_pending`, `retained_workspace_deletion_failed`, `retained_workspace_release_scheduled`, `retained_workspace_release_cancelled`, `retained_workspace_release_succeeded`, `retained_workspace_release_failed`, `worktree_deletion_refused` |
| `workspace-processes.ts`, `workspace-io.ts`, `workspace-placement.ts` | Sandbox v1 processes, files and paths | `sandbox_v1_process_*`, `sandbox_v1_exec_*`, `sandbox_v1_signal_*`, `sandbox_v1_file_refused` |

Helper modules such as `notifications.ts`, `accepted-handles.ts` and `scope-handle-*.ts` are not in the table. Search the folder for their messages. Tests that need the DO's private fields use `test/integration/helpers/sandbox-seams.ts`.

### AWS BYOC EC2 Teardown

`src/sandbox-control/aws-ec2-lifecycle.ts` stops, terminates and deletes the volumes of one EC2
workspace. The environment-builder VM uses the same controller, so its teardown reports the same
events. The teardown is re-driven by later alarm passes, so each event below is written once per
step transition, not once per pass. They are Worker records with `logTag: sandbox_control` and the
field `sandboxId`, because the provider call can run outside the DO log context. Filter on
`diagnosticEvent` to read one series.

Every event carries `sandboxId`, `generation`, `step`, `outcome`, `vmState` and `volumeCount` when
the step observed them. `volumeCount` is the instance's block device count before the
generation-volume step, and the count of volumes tagged for the generation at and after it. No
account, instance or volume id is logged. An unchanged observation on a later pass writes nothing;
the line written when it changes carries `occurrences` for the closed observation. A line with
`occurrences` is a closing summary, not a new request or skip; exclude it when counting volume
events.

| Event | Steps | Answers |
|---|---|---|
| `aws_ec2_workspace_retained` | `retain` | Did this stop keep a disk instead of terminating it, and how big is it? `diskSizeGiB` is the pinned root size. Distinct `sandboxId`+`generation` pairs in a time window are a historical count of generations that entered `retained`, not current inventory: a resumed and stopped generation logs again, and a later destroyed disk stays in the window. Subtract pairs with a later `aws_ec2_destroy_finished` to drop destroyed disks. |
| `aws_ec2_terminate_requested` | `terminate` | Did we ask AWS to terminate the instance, or is the teardown stuck before that? |
| `aws_ec2_terminate_observed` | `terminate` | Did this pass see the instance as terminated? A missing line does not prove the termination failed: if the instance disappears between passes, `aws_ec2_destroy_pending` may show `instance_absent` while the absence settles, and `aws_ec2_destroy_finished` confirms the disk and record are gone. |
| `aws_ec2_volume_delete` | `volume_delete` | What did this pass ask for each volume: `outcome=requested` after a successful `DeleteVolume` call (which also treats `InvalidVolume.NotFound` as success), or `outcome=skipped` with `reason=attached` (another instance still holds it) or `reason=not_available` (not `available` yet), plus `volumeState`? Events are keyed per volume without logging its id, so two volumes with the same state each write a line and a repeated listing writes nothing. |
| `aws_ec2_destroy_pending` | `egress_revoke`, `terminate`, `instance_absent`, `volume_delete`, `root_volume` | Where is the destroy waiting now? A step that never advances is the leak or the stuck teardown. |
| `aws_ec2_destroy_finished` | `destroy` | Did the instance, every generation volume and the workspace record actually go away? |
| `aws_ec2_teardown_error` | `find_instance`, `verify_root`, `stop`, `read_clean_stop`, `delete_launch`, `terminate`, `delete_clean_stop`, `list_volumes`, `volume_delete`, `root_volume` | Did AWS reject a teardown step? It carries `statusCode` (omitted when AWS did not answer with an error status, for example a transport failure) and the AWS `errorCode`. An ownership mismatch or another guard failure of our own is not reported here, although the AWS read that produced the instance still is. |

`aws_ec2_workspace_retained` and `aws_ec2_destroy_finished` answer the provider question. The
`retained_workspace_release_*` events in `workspace-teardown.ts` answer the policy question that
reuses this teardown, so a release shows both.

## Interpreting Common States

- Worker queueing succeeds, but no wrapper logs appear:
  - inspect pending flush scheduling, sandbox creation, and wrapper startup logs in `dev/logs/cloud-agent-next.log`.
- Worker log shows `Failed to issue Kilo session capability` / `Worker "git-token-service-dev" not found`:
  - the `GIT_TOKEN_SERVICE` service binding did not resolve. This fails before
    any wrapper or sandbox work, so no wrapper log or fake-LLM traffic exists.
    Check `.wrangler/dev-registry/` for a missing `git-token-service-dev`
    entry; if absent, `pnpm dev:restart cloudflare-git-token-service` and
    confirm it reappears before retrying the turn.
- Turn stalls in `preparing` (repeats several times, no kilo events, no
  fake-LLM traffic):
  - the wrapper inside the sandbox is failing to start. Look for
    `Reconciling physical wrapper stop … reason: 'startup-failed'`,
    `ContainerControlConnection upgrade returned retryable status` (503),
    or `Container is not listening to port …` in
    `dev/logs/cloud-agent-next.log`, then read the wrapper log inside the
    sandbox (`/opt/kilo-cloud/logs/kilocode-control-wrapper.log`) for bootstrap/import detail. The
    503 from the container control connection means the Docker container's
    control plane isn't ready — this is an environmental issue under Docker
    Desktop load, not a code regression. If the failure is transient, suspect
    Docker contention: leftover stopped containers, a competing dev session
    also running Cloud Agent sandboxes, or stale DO alarm timers from
    previous sessions. Confirm the fake LLM was never reached with
    `curl -s -H "Authorization: Bearer ${FAKE_LLM_ADMIN_TOKEN:-local-fake-llm-admin}" $FAKE_LLM_URL/test/requests` —
    a flat `chatCompletions` count
    proves the stall is upstream of kilo inference. A 401 means the admin token
    differs from the one the fake was started with.
- Wrapper log reaches bootstrap/import, then repeats:
  - inspect import metadata, import exit code, and post-import `getSession()` lookup.
- Wrapper ingest connects, but UI stays stale:
  - inspect stream replay/hydration logs and whether persisted events were broadcast.
- Wrapper completes, but external consumers do not update:
  - inspect callback enqueue, queue consumer, delivery classification, and retry logs.
- Container disappears with little Worker noise:
  - inspect Docker container lifecycle and the final wrapper/Kilo logs copied from the sandbox while still available.
  - A killed container is not a separate control-plane case. The wrapper socket closes, or the 45-second heartbeat deadline closes it. The allocation stays `disconnected` until the earlier of the reconnect window (90 seconds) and the idle deadline. It then stops: `connection_lost` when the reconnect window expires first, `sandbox_stopped` when the idle deadline expires first. The next message prepares a new sandbox. There is no provider poll. Local `docker kill` may not deliver `webSocketClose` promptly; the heartbeat alarm is the backstop, and a late Wrangler alarm makes that backstop late.

## Local Smoke Harness

For end-to-end fake-LLM coverage, use:

- `services/cloud-agent-next/test/e2e/README.md`
- `pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts <lifecycle> <conversation>`
- `pnpm --filter cloud-agent-next run e2e:local`

The harness helpers in `services/cloud-agent-next/test/e2e/sandbox-control.ts` already encode the same Docker log-discovery patterns used in this document.

## Safety Notes

- Do not log or paste auth tokens, callback authorization headers, cookies, webhook secrets, or signed URLs.
- Prefer IDs, status codes, timing, counts, and lifecycle states when adding new diagnostics.
- Sandbox logs are disposable local artifacts; copy them before destroying or restarting the container if they matter to the investigation.
