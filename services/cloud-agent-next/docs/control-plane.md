# Cloud Agent control plane (`workspace_*` sessions)

This is the single design and acceptance spec for the `workspace_*` control plane: the Session DO
(`SandboxSession`), the Sandbox DO (`SandboxControl`), the in-container supervisor and the control
wrapper. Product rules stay in `.specs/cloud-agent-session.md`. The retired `agent_*` plane is
out of scope; old session IDs are rejected.

## 1. Principles

1. **Cloud Agent is infrastructure around Kilo.** It keeps a sandbox and Kilo running, passes
   messages from the user to Kilo, passes events and turn outcomes back, and stops idle sandboxes.
   Agent behavior belongs to Kilo.
2. **Best effort in a forgiving environment.** Every wait is bounded. There is no exactly-once
   delivery; a rare duplicate or lost prompt is accepted. A new message or Stop always starts
   recovery, so a session is never stuck.
3. **One owner per decision and per timer.** The component that runs a step owns its timeout and
   retries. A requester keeps at most one backstop timer and never guesses the result of work that
   another component owns.
4. **Short calls and notifications.** No RPC stays open while a long step runs. Long steps end with
   a notification.
5. **One state value per entity.** Each message, route and allocation has exactly one state from a
   small closed set. No side flags, proofs or counters that together encode a state.
6. **No old-plane backward compatibility.** Sessions created before the rewrite are not supported. There is
   no old-plane data migration and no support for older wrapper versions. A Durable Object instance that
   still holds old-plane storage is wiped on first access; the Sandbox DO first stops the old
   allocation so no old container keeps running.
   Current-generation SQLite contract upgrades are not old-plane storage.
7. **Public surfaces stay stable.** The tRPC API, the `/stream` event schema
   (`src/shared/protocol.ts`), reports and callbacks keep their current shapes.

## 2. Components

| Component                                                           | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Does not own                                                                                                           |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Worker                                                              | Authentication, organization and worktree access, billing eligibility on send, tRPC, `/stream` and terminal WebSocket upgrade, preview on/off (`PREVIEW_HOST_SUFFIX`), `/preview/open` hop, preview hostname dispatch, entry-ticket validation, session-token cookie, entry 303, per-request access checks, and preview request/response header sanitisation (`src/shared/preview-headers.ts`), runtime artifact downloads by grant, startup-failure report admission | Message, route or sandbox state                                                                                        |
| Session DO, one per session                                         | Message queue and message states, route view, event log and client stream, question/permission projection, per-message reports and batch callback, current runtime authorization and delegated Kilo token renewal, preview eligibility and sandbox lookup                                                                                                                                                                                                             | Sandbox lifecycle, preparation steps, Kilo health, turn outcome                                                        |
| Sandbox DO, one per `sandboxId`                                     | Allocation lifecycle through the provider adapter, startup mode and startup command, wrapper socket, per-session routes, forwarding in both directions, activity, idle stop and provider lease, billing admission and attribution, wrapper and session credentials, preview target coordinates                                                                                                                                                                        | Message states, Kilo health, turn outcome, workspace steps, physical billing intervals (container lifecycle owns them) |
| PreviewTunnel DO, one per allocation (`<sandboxId>:<allocationId>`) | The wrapper's preview tunnel socket, HTTP and WebSocket preview streams on it, stream slots, the tunnel demand                                                                                                                                                                                                                                                                                                                                                        | Access checks, allocation state, activity, any control path                                                            |
| Bootstrap, inside the container, `downloaded` mode only             | Verify and install the selected runtime, exec the supervisor, report one startup failure                                                                                                                                                                                                                                                                                                                                                                              | Allocation decisions, retries                                                                                          |
| Supervisor, inside the container                                    | Restart a crashed wrapper, bounded                                                                                                                                                                                                                                                                                                                                                                                                                                    | Anything else                                                                                                          |
| Wrapper, one per sandbox                                            | Connection to the Sandbox DO, route preparation (clone, checkout, setup commands, Kilo runtime, Kilo session), Kilo supervision and restart, prompt submission, event streaming, turn outcome, finalization (auto-commit, condense), activity heartbeat, terminals, worktree changes, the preview tunnel client (open on demand, forward to loopback)                                                                                                                 | Sandbox lifecycle, message states                                                                                      |
| Kilo                                                                | Agent execution, provider retries, native history published to session-ingest                                                                                                                                                                                                                                                                                                                                                                                         | Infrastructure                                                                                                         |

Wrapper upgrades are authenticated before Sandbox DO stub lookup. The Worker validates a bounded
HS256 launch envelope using the existing signing secret, with a domain-separated
`cloud-agent-control-wrapper-launch` audience and `control_wrapper_launch` purpose. It binds the
original random launch credential to the exact sandbox ID and allocation UUID. It has no clock
expiry or refresh protocol: admission lasts for that allocation, subject to the Sandbox DO's
authoritative current-allocation and credential-hash checks. There is no unsigned-wrapper bypass.
Missing/malformed bearer headers and invalid IDs are rejected without DO lookup. Invalid signatures,
wrong-purpose/sandbox envelopes and credentials invalidated by signing-key rotation receive
`shutdown` and prompt closure on a short-lived Worker-local socket, without DO lookup. A temporarily
unavailable signing secret returns 503, so ordinary bounded-backoff reconnect remains possible.

### Sandbox provider owners

| Concern                                                                                                                                             | Owner                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Feature support                                                                                                                                     | `SANDBOX_PROVIDER_CAPABILITIES` in `packages/worker-utils/src/sandbox-provider-capabilities.ts`, read with `providerSupports` |
| Each unsupported feature and its class (`gap`, `intentional`, `retired`)                                                                            | `src/sandbox-control/provider-gaps.test.ts`                                                                                   |
| Provider facts that are not features: label, reserved ports, launch env, customer credential, unique allocation name, credential transport, retired | `PROVIDER_DESCRIPTORS` in `src/shared/sandbox-provider.ts`                                                                    |
| Adapter construction                                                                                                                                | `createProviderAdapter` in `src/control-plane/sandbox/provider-adapters.ts`                                                   |
| Shared adapter behavior                                                                                                                             | `src/sandbox-control/provider-contract.test.ts`                                                                               |

Code gates a feature with `providerSupports`, not with a provider-name comparison. A new provider
adds a table row, a descriptor, a `case` in `createProviderAdapter` and a contract harness. The type
checker rejects the change until all four exist. The Sandbox DO calls snapshot methods only through
the adapter's optional members, because a stub adapter has none.

## 3. Topology and identities

### Network secrets

Environment and profile rows can use `delivery: 'network'`. Existing rows keep `env` delivery.
Network values store `{ "network": <RSA+AES envelope> }`, not an ordinary envelope.
Older Workers reject this wrapper instead of delivering plaintext during a rollout or rollback.
An AWS EC2 environment row stores `{ "aws": { installation, parameter, version } }` instead.
The value is in the stack's SSM; see `docs/aws-byoc.md`.
The profile merge carries `networkSecrets` separately from environment values.
Only Cloudflare Containers and AWS EC2 can prepare a workspace with network secrets. Other
providers fail with `Network secrets require a Cloudflare or AWS EC2 sandbox`; no plaintext
fallback exists. `networkSecretProviderError` in `@kilocode/worker-utils/network-secrets` owns
which provider accepts which store.

The Sandbox DO stores one encrypted network-secret snapshot per workspace scope in
`network_secret_snapshots`. Each entry has a `kcp1` alias with purpose `secret`.
Allocation changes retire active grants, not this snapshot. Reissued grants reuse its aliases.
Route release keeps the snapshot. Workspace or standalone session deletion removes it.
The spec and wrapper receive only `KEY=<alias>`.
Workspace setup commands and agent commands use the same aliases.

Cloudflare snapshot builders also receive aliases in their setup environment. The environment
coordinator stores encrypted, build-scoped grants and owns their allocation and deadline.
Builder aliases use the same `kcp1` purpose and resolver RPC contract. Every fresh Cloudflare
builder installs outbound interception, with or without network secrets, because a refused start
can retain interception rules. All builder HTTP(S) egress therefore invokes `ContainersOutbound`
once per request. Build tools must trust the injected CA; a client with pinned certificates fails.
The shared resolver routes
their `environment-build:<id>` scope to that coordinator, and uses the same admission helper.
The proxy still authenticates the platform container identity. Only an active `preparing` build
can resolve its aliases. Capture, cancellation, expiry, and terminal cleanup revoke them.
Vercel builders refuse network secrets. Build aliases expire with the build; saved tool configuration
should reference the variable name rather than persist an expanded build alias.

`ContainersOutbound` checks egress policy, then routes network aliases before SCM forwarding.
Restricted egress includes the snapshot's exact secret hosts. The existing credential admission
checks the live allocation, container binding, owner, scope membership, and grant expiry.
The existing `resolveCredential` RPC decrypts a network value only for an admitted request.
The provider-neutral substitution module supports header values and Basic passwords.
It replaces exact alias tokens only, pins the Host header, and never follows redirects.

Network secrets require HTTPS on port 443. IP literals, local or metadata names, Kilo endpoints,
and managed SCM endpoints cannot receive them. `npm.pkg.github.com` is an explicit exception.
Configured Kilo and GitLab hosts are checked again at grant creation and resolution.
An unknown alias, wrong host, unsupported URL placement, or mixed SCM/network request receives
a specific `403 network_secret_*` response. Temporary resolver faults return retryable
`503 network_secret_unavailable`, not an unknown-secret error. The retry flag follows the resolver's
classification; permanent policy failures return a value-free denial. No upstream request follows a denial.
Bodies and responses are not substituted. Header echoes and exchanged tokens can expose values.
Clients that validate token formats locally can fail because they see an alias.

Egress audit records include `credentialKey` and `credentialDecision` for one credential, or a
`credentialDecisions` list on the same record for multiple credentials. They never include values,
aliases, request paths, or query strings. A wrong host fails immediately instead of producing
an unclear upstream authentication error. Token-format checks can fail before a request exists.

Feature-era private route and audit records are not backward-compatible with pre-feature Workers.
A rollback must retain a Worker version that understands these records. The PostgreSQL wrapper
still prevents an older reader from projecting a network value as a plaintext environment variable.

### Ownership

- One Session DO per `sessionId` (`workspace_*`). One Sandbox DO per `sandboxId`.
- Sandbox ownership has exactly two supported forms: **one standalone session without a workspace
  per sandbox**, or **one workspace per sandbox, containing any number of sessions**. Sessions in
  the same workspace share its sandbox and runtime. Independent workspaces and standalone sessions
  never share a sandbox. The `workspace_*` session ID prefix does not imply workspace membership.
- All new functionality targets this exclusive ownership model. It does not need to support
  sandboxes shared across independent workspaces or standalone sessions. Legacy shared keys
  (`usr-`, `org-`, `bot-`, `ubt-`) only decode; nothing creates them. Retained legacy shared-sandbox
  decoding and cleanup are compatibility-only, not a supported topology to extend.
- A **route** is one session on one sandbox: `sessionId`, worktree directory, `kiloSessionId`.
  New allocations with a compatible wrapper share one Kilo runtime per directory.
  Existing allocations retain their original `runtimeIsolation` and HOME keys until normal replacement.
  Profile MCP, environment values, secrets, skills, agents, commands and setup commands
  belong to the workspace runtime. MCP and the other workspace configuration initialize once,
  when the workspace is created; a rehydrated workspace restores its stored configuration.
  Sibling chats attach to that configuration and do not get a per-chat copy. Independent
  workspaces remain isolated.
- Compatible routes reference one Sandbox-owned credential scope. Scope membership includes every
  eligible root Kilo session. Shared runtimes use **one handle per worktree scope**.
  Existing allocations retain per-session handles. A modern grant never merges with a legacy grant.
- `messageId` is the permanent message identity. The wrapper passes it to Kilo as the user message
  ID.
- `allocationId` identifies one physical allocation. `wrapperId` is random per wrapper process. A new
  `wrapperId` on the same allocation means the wrapper restarted and its Kilo state is gone.

## 4. Normal flow

1. The user sends a message. The Worker checks access and billing, then calls the Session DO.
2. For a fresh message while existing work is preparing, the Session DO first confirms the owner
   within the transport bound and settles a known failed old attempt's existing work. It then stores
   the new message as `queued`; unavailable confirmation retains the existing queued intent.
3. If the route is `ready`, go to step 7. Otherwise the Session DO calls `prepare` on the Sandbox DO.
   `prepare` is idempotent and returns at once. It carries this chat's newest workspace stop epoch
   and the oldest queued message's creation time; after a workspace Stop, the Sandbox DO refuses a
   prepare for work created before that Stop and returns `unknown` with the current epoch.
4. The Sandbox DO makes sure an allocation is `connected`: create the sandbox, launch the
   supervisor and wrapper, wait for the wrapper to connect.
5. The Sandbox DO sends `session.prepare` to the wrapper. The wrapper runs the workspace steps and
   reports progress, then `session.ready` or `session.failed`.
6. The Sandbox DO notifies the Session DO: progress, `ready` or `failed`. On `failed` the Session DO
   fails its queued messages.
7. On `ready` the Session DO calls `deliver` with all queued messages in order. The Sandbox DO
   writes them to the wrapper socket and returns `sent`, or `not_ready` if it cannot write. The
   Session DO marks sent messages `accepted` and keeps the others `queued`.
8. The wrapper submits ordinary prompts to Kilo promptly, also while a turn runs. Submission stays
   sequential: a command or summarization response may delay later messages until it returns.
   Kilo events stream back through the Sandbox DO to the Session DO and the client.
9. When the turn ends, the wrapper sends one outcome. The Session DO applies it to the accepted
   messages.

## 5. Session DO

### Message state

`queued` → `accepted` → `completed` | `failed` | `cancelled`. A terminal state is final.

A message stores `messageId`, its immutable intent (turn, agent, model, attachments,
finalization), `state`, `createdAt`, `acceptedAt`, `settledAt` and a failure `reason` when
terminal. It may also store a billing failure, container metadata and a settlement record.
The settlement record holds the failure and gate facts, the final assistant message ID and
the last seen branch available when the message settles.

| Event                                     | Effect                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send                                      | Before a fresh admission with existing preparing work, confirm the owner and settle a known failed old attempt's existing work. Append `queued`. Route `ready`: deliver. Otherwise: `prepare`, and act on the view it returns.                                                         |
| Route ready                               | Deliver all `queued` in order.                                                                                                                                                                                                                                                         |
| Deliver returns `sent`                    | Those messages become `accepted`.                                                                                                                                                                                                                                                      |
| Deliver returns `not_ready`               | Keep `queued`; call `prepare` and act on the view it returns.                                                                                                                                                                                                                          |
| Route progress                            | Show the preparation step. No message change.                                                                                                                                                                                                                                          |
| Route reconnecting                        | Store the view. No message change and no client-visible change.                                                                                                                                                                                                                        |
| Route failed (reason)                     | All `queued` and `accepted` → `failed` with the reason.                                                                                                                                                                                                                                |
| Route lost (reason)                       | All `accepted` → `failed` with the reason. `queued` stay; if any, call `prepare`.                                                                                                                                                                                                      |
| Owner view names a replacement attempt    | Before storing the new view, all old `accepted` → `failed` (`agent_restarted`). Never replay them; keep `queued` for the new owner.                                                                                                                                                    |
| Outcome (status, reason, `lastMessageId`) | Every `accepted` message up to and including `lastMessageId` takes the status. If `lastMessageId` is unknown, every `accepted` message does.                                                                                                                                           |
| Stop                                      | If any route in the workspace is `preparing`, confirm a workspace Stop with the Sandbox DO before cancelling local work: every chat in the workspace is cancelled and the sandbox stops. Otherwise cancel this chat's `queued` and `accepted` messages and send `abort` (best effort). |
| Cancel one queued message                 | That message → `cancelled`.                                                                                                                                                                                                                                                            |
| Backstop alarm                            | `queued` older than its queued backstop → `failed` (`preparation_timeout`). `accepted` older than its accepted backstop → `failed` (`no_outcome`).                                                                                                                                     |

Environment preparation is workspace work, not chat work: one sandbox serves one
workspace, and its preparation, runtime and physical allocation are shared by every
chat and worktree in it. A new session's sandbox id is derived from its own root
session, and worktree siblings inherit that id, so independent workspaces never
share a Sandbox DO. (Retired shared sandbox keys still decode for stored metadata;
whatever routes they host are treated as one workspace.) Stop during preparation
therefore stops the whole workspace: a fresh Stop retires every route that exists
when it runs (including work prepared after the caller captured `requestedAt`),
records a durable stop epoch, notifies every Session DO so each settles its own
queued and accepted work as cancelled, and stops the physical allocation. Sibling
chats are cancelled, not preserved. A different workspace is a different Sandbox
DO and is untouched. A preparation for work created before the Stop is refused by
the recorded epoch, so a stale queued message cannot revive the workspace; a
message created afterwards is new intent and may prepare again. A repeated Stop
with the same `requestedAt` is idempotent and preserves routes that started after
the accepted Stop. Before a route is deleted, its `workspace_stopped` payload is
persisted per session; the Sandbox alarm replays it until that Session DO
acknowledges the exact epoch/attempt, so a dropped dispatcher send or eviction does
not leave a sibling running. `status` also carries the authoritative
`workspacePreparing` and stop epoch/at, and the Session alarm checks it before
applying a backstop failure. Stop on a workspace with no preparation keeps
per-chat behaviour: it aborts the Kilo turn and does not stop the workspace. Stop
does not rewrite terminal message outcomes. If the workspace Stop RPC fails within
its transport bound, return an error without settling local work or reporting a
completed Stop. The user can retry; an RPC that completed remotely still notifies
each Session DO through the durable stop notification.

Late outcomes and notifications for terminal messages are ignored. The backstop exists only for
lost notifications; the Sandbox DO and the wrapper settle every normal case earlier. Both values
are derived from the owners' timers so the backstop does not end work within its owner's bound:
queued = reconnect window (90 s) + one preparation attempt (the sum of its step bounds, below) + 3 min, which covers the
longest normal wait (a message sent while the socket is down, then a fresh attempt on a new
sandbox); accepted = turn hard cap (12 h) + 5 min. The hard cap bounds one native execution, not
an accepted message, so a batch whose follow-up waits behind a serialized command spans several
executions and can outlive the accepted backstop (see "Prompts and turn outcome" in section 7).
After every message change the Session DO sets the alarm to the earliest backstop,
transport-recovery, report or callback obligation, and clears it when none remains (for example
after Stop and successful terminal reporting).

### Queued transport recovery

The Session DO bounds each complete Sandbox transport pass (status, prepare and/or deliver,
including platform RPC retries for marked reads) by one caller-owned two-second deadline through
`withCallScope`. Best-effort abort forwarding has the same bound, after messages are durably
cancelled. Timed-out
RPCs may still finish remotely; queued replay keeps immutable IDs/intents and accepts ambiguous
duplicate delivery. Accepted messages are never replayed and terminal messages remain final.

Exhausted transport retries preserve queued intent and schedule at most one durable Session-level
deadline, folded into the existing alarm. The stored obligation is the due time and `since`, the
start of the current window of unanswered passes. The alarm runs one bounded recovery pass and keeps
the obligation until the pass replaces or clears it. A reset during the pass preserves `since`.
The pass reads the passive `status(sessionId).view`, then prepares
unknown/old failed work or delivers ready work. A returned ready view after `not_ready` does not
recursively deliver. A pass that the Sandbox does not answer (no peer, or an RPC that misses the
pass deadline) arms the next pass of the same window: 15 s after the window opens, then 30 s, then
60 s apart. The delay comes from `now - since`, never from a pass counter. The first such pass at
least 90 s after `since` ends the window instead: queued work fails as `sandbox_unreachable` and an
open preparation row closes with that reason. Accepted work keeps its own backstop. With the 2 s
pass deadline, a window that opens at the first failure ends about 111 s later; the queued backstop
stays the last resort. The bound is per window, so a message sent late in an open window can fail
within seconds. Any answer ends the window, so the next failure opens a new one. That includes an
answer without progress, such as `not_ready` then a `ready` view, or a prepare that returns the
same failed attempt: queued work then waits on the status check and the queued backstop. Delivered
or terminal queued work cancels the obligation; normal preparing/reconnecting owner views end the
window. While work stays queued and no pass is due, the obligation is a slow status check 60 s
later, stored without `since`. It reads the passive view and acts on it like a recovery pass, so
a lost route notification or a rolled-back acceptance is found within a minute. A check that reads
the same preparing or reconnecting attempt only arms the next check; an unanswered check opens a
window.
Reconstruction honors the stored deadline and window without moving message or Sandbox-owned
deadlines. A stored bare due time from an earlier deploy reads as a window opened one delay
earlier.

When queued work still names a failed attempt, an unanswered recovery window is open, or a preparing
route receives terminal/readiness or different-attempt hints, notifications first confirm the
Sandbox's current passive view. That authority, never UUID ordering,
rebinds the attempt fence. New-attempt progress/ready is adopted; genuinely failed new attempts settle
work with their own reason. The old failed attempt cannot settle an unstarted retry; if still current,
preparation is retried within the bounded pass. Failed confirmation keeps the existing scheduled
obligation and its window: a notification never moves the deadline or `since`. Stale notifications
remain rejected after rebinding, and transport errors never synthesize an `unknown` route view.
Matching preparing notifications retain their step; matching failed notifications retain their
subtype only when the passive view also confirms the failure reason, before terminal settlement.

Attempt replacement owns retirement even if the old `lost` notification arrives later: accepted
work fails before the new attempt is stored, including a ready return after `not_ready`. A later
new-attempt outcome cannot complete the old accepted work. Fresh admission confirms existing
preparing work before adding a new message, so a known retired attempt's queued work can fail
explicitly without failing that new message. A queued message has no per-attempt ledger: when
confirmation is unavailable, or replacement already occurred without a known failure boundary,
old and new queued intent cannot safely be split retroactively. Keep that queued intent for the
authoritative owner rather than guess membership from IDs or timestamps. These reads are bounded.
Apart from user and notification triggers, the only periodic read is the slow status check of
queued work, one per minute; original backstops remain.

### Route view

`unknown` | `preparing(step)` | `ready` | `reconnecting` | `failed(reason)`. It is the last view
from the Sandbox DO, from a notification, `prepare` or the passive recovery `status(...).view`.
It decides between `prepare` and `deliver`, and drives the preparation rows and `cloud.status` (section 10). The
public stream has no reconnecting status today, so `reconnecting` changes no client-visible state.

### Events, questions and callbacks

- Wrapper events are appended to the event log and broadcast on `/stream` with the current schema.
  The Session DO emits `cloud.message.*` events on message changes and `preparing` events from route
  progress.
- Session event error fields use the shared public failure projection before event storage and delivery.
  Public execution-stop notices retain their bounded reason and recovery guidance.
- Pending questions and permissions are projected from events. Answers go to the wrapper through the
  Sandbox DO. If the turn already settled, for example because the sandbox stopped, the answer is
  sent as a new message. The answer call itself also reports a retryable refusal. That happens when
  the live route cannot take the reply and the interaction still waits. The same reply is then
  admissible after the route returns. The answer call only preflights that new turn; the admit call
  rebuilds it from the session's current state and reports `sent`, `queue-full`, `retry` or
  `not_connected`. `retry` means the named interaction is still pending and this reply could not be
  taken, so the caller can use the same reply again; `not_connected` is terminal for that reply.
  The answer call reports a non-terminal `invalid` refusal instead when the reply of a settled turn
  carries no text, so the interaction stays answerable by a different reply.
- Each terminal message produces one report. The batch callback fires when no `queued` or
  `accepted` message remains (current callback semantics).
- A new pending question in a child with a workspace callback target produces an interaction
  callback. Its outbox entry is keyed by question ID independently of terminal reports.
  The parent receives the question and options and can use `answer_question` or `reject_question`.
- The per-user facade serves native `/event` and `/global/event`. `/event` first opens the same
  session `/stream?replay=false` log the client stream uses and buffers its live frames, then pages
  the `nativeSnapshot`, writes the fence, and delivers the buffered and later frames above it. The
  durable log is the only cursor: the tail advances a monotonic last-delivered persisted id but
  does not resume after a gap, because a gap cannot be proven continuous. Each failure emits one
  `kilo.native.resnapshot` and closes the response: `continuity_unproven` for an upstream transport
  gap, an identity change or a retained-buffer overflow; `snapshot_too_large` for an oversized
  snapshot; `snapshot_unavailable` when a snapshot page read fails. The client rebuilds and
  re-attaches. A plain Session DO eviction does not emit a resnapshot. `/global/event` opens one
  live-only tail per owned root without history.

## 6. Sandbox DO

### Startup modes

The Sandbox DO selects the first process of a sandbox. The provider runs it and does not interpret it.
New allocations download their runtime (Kilo and the supervisor) onto a runtime-free base image.

- **Contract.** `launch(ref, { command, env }, options)` takes the command as an argv; a script is
  `['/bin/sh', '-c', script]`. Native uses it as the start entrypoint, and as the exec on a
  `sleep infinity` main process. Vercel runs it without a login shell.
  A provider never chooses a Kilo version, reads a release descriptor or owns
  a deadline other than `deadlineAt`.
- **`downloaded`.** `downloaded-startup.ts` reads the release descriptor, confirms both payload
  objects, mints an artifact grant and renders the bootstrap (`runtime-bootstrap.ts`). The bootstrap
  installs the CLI and control payloads under `/opt/kilo-cloud`, points the stable paths at them,
  removes the grant and execs the same supervisor argv. The native PID 1 check, the `pgrep` probe
  stay unchanged.
- **Selection.** `startup-selection.ts` reads the mode and the native image from Worker
  configuration once per create attempt. Only `downloaded` and `runtime-free` are accepted;
  omitted mode/image values select those defaults, but a release descriptor is required.
  Retired SDK pins cannot create compute. Vercel executes the trusted installer as root
  against the customer snapshot. Its base digest excludes the downloaded CLI and wrapper release.
  Any invalid pair, a `downloaded` pin without a descriptor, or a missing descriptor or payload object fails
  `invalid_configuration` before provider work. An R2 read error is a transient create error.
- **State.** The repository-launch record stores the allocation's mode, and both record writers
  keep it. There is no other new
  allocation state. Install time is inside the wrapper first-connect timer. Success is the wrapper
  `hello`; failure is one bootstrap report. Neither adds a provider poll.
- **Grant.** It names only the two selected payload hashes and the artifact audience. It expires at
  `createDeadlineAt` plus the first-connect timer, because the install can continue in `starting`. It
  is never persisted or logged, and never reaches the supervisor or Kilo env or arguments.
- **URLs.** Artifact and report URLs come from `WORKER_URL`. The native egress allowlist already
  holds that host, so restricted egress needs no new rule. There is no separate artifact origin.

**Startup failure report.** The bootstrap sends `{ allocationId, code }` with the wrapper launch
credential. Admission is the same as `hello`: the Worker checks the signed launch binding before DO
lookup, then the Sandbox DO checks the credential hash and the current allocation. The DO applies
`startup-failed` only in `creating` or `starting`. The first accepted report leaves those states,
so a later report changes nothing.

| Code (exit)                                                                                                 | Kind      |
| ----------------------------------------------------------------------------------------------------------- | --------- |
| `artifact_unavailable` (70), `base_incompatible` (72), `install_interrupted` (74), `deadline_exceeded` (75) | Retryable |
| `artifact_unauthorized` (71), `artifact_invalid` (73), `cli_probe_failed` (76), `supervisor_missing` (77)   | Permanent |

- A permanent code fails the preparing routes at once with `runtime_<code>`. A retryable code keeps
  them `preparing` for a new allocation within the route deadline, like a transient create error.
- After a repository start the wrapper never connected, so the existing first-start rule starts
  the next allocation from the image. `runCreate` never overlaps, so `recordLaunch` writes the
  source before the next start reads it, also for a report in `creating`. `base_incompatible` on a
  fresh image is a configuration error that the deploy blocks; if it happens, routes fail at the
  deadline with `preparation_timeout`.
- The report itself is not a snapshot failure and does not count against the snapshot failure
  budget. A bootstrap that exits before the first PID 1 check of a repository start is still one
  under the baseline rule when the provider failure wins: the in-attempt image fallback runs once,
  and its credential rotation rejects the first launch's report. When the report wins, the
  allocation leaves `creating` and the fallback does not run.
- If the report cannot reach the Worker, the first-connect timer applies.
- A retryable report can stop an allocation while its launch is still pending. Preparing work
  keeps an alarm at the existing create-retry interval. After instance loss, that alarm resumes
  allocation with the same route attempt and deadline. It makes no provider call while the
  original launch remains in flight. A lost launch result keeps the baseline unresolved-source
  behavior; the report does not create source evidence.

### Allocation state

| State                    | Leaves to               | On                                                                                                                               | Timer                                                |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `stopped`                | `creating`              | `prepare` for a session or pending retry work after reconstruction                                                               | Existing route retry interval when work remains      |
| `creating`               | `starting`              | Provider created the sandbox and launched the startup command                                                                    | Provider call 2 min                                  |
| `creating` or `starting` | `stopping`              | Accepted `startup-failed` report: a permanent code fails preparing routes at once; a retryable code keeps them `preparing`       | Existing ladder                                      |
| `creating`               | `creating` or `stopped` | Transient create error: one create retry after a 10 s pause while a route deadline remains, else stop                            | —                                                    |
| `creating`               | `stopping` or `stopped` | Classified permanent create/launch error: fail preparing routes immediately; an owned physical ref uses the existing stop ladder | Existing ladder when a ref exists                    |
| `starting`               | `connected`             | Wrapper `hello` accepted                                                                                                         | 5 min without `hello` → `stopping`                   |
| `connected`              | `disconnected`          | Socket closed, or no heartbeat for 45 s                                                                                          | —                                                    |
| `connected`              | `stopping`              | Inactive heartbeat after 1 min for unattended routes, no activity for 10 min otherwise, or explicit stop or delete               | Unattended idle 1 min; existing idle backstop 10 min |
| `disconnected`           | `connected`             | Wrapper `hello`, same or new `wrapperId`                                                                                         | —                                                    |
| `disconnected`           | `stopping`              | No activity for 10 min, or 90 s after the last frame received, or explicit stop or delete                                        | Idle 10 min, or reconnect 90 s, whichever is earlier |
| `stopping`               | `stopped`               | Provider confirms stop, or the existing stop ladder ends                                                                         | Existing ladder                                      |
| any                      | `stopped`               | Provider reports the sandbox gone                                                                                                | —                                                    |

- A `hello` from a stale `allocationId`, an older protocol version or a bad credential gets
  `shutdown`. The wrapper exits with code 0 and the supervisor does not restart it.
- Before retaining a wrapper socket, the Sandbox DO verifies the signed launch binding, its
  credential hash and the current allocation. A correctly signed retired allocation receives
  `shutdown` without retaining a candidate. Signature validity alone is not allocation authority.
- At most two unbound candidates per allocation may handshake concurrently. Capacity overflow
  closes a short-lived socket with 1013, permitting ordinary reconnect rather than terminal shutdown.
  A candidate never displaces the healthy bound connection until a valid `hello` completes. The
  existing protocol, allocation, credential and connection-identity fences remain authoritative.
- Each unbound socket stores one 30-second `hello` deadline in its hibernation attachment. Its
  earliest deadline participates in the existing Sandbox alarm, including during in-flight create
  and in `stopped`. Reconstruction retains the original deadline; malformed/non-hello frames do not
  extend it. A late `hello` is not accepted. Successful hello removes that obligation. Expiry closes
  only the unbound socket, not the allocation or routes, and causes no activity, heartbeat loss,
  billing/provider work or physical start/stop.
- A `prepare` during `stopping` stores the route as `preparing` and returns its view at once. The
  Sandbox DO starts `creating` after `stopped`.
- Native provider stop interrupts a pending main-process readiness probe for the same allocation.
  This releases the provider queue for destruction. Physical start, billing and destruction stay
  serialized. A late probe cannot mark the old allocation running or change its replacement.
  Stop also cancels queued launches and launches awaiting pre-start work before physical start.
  The Sandbox DO treats this cancellation as `launch_interrupted`, without a snapshot retry or
  create-failure diagnostic. The caller that requested the stop owns its completion.
- On `stopping` or `stopped`, every `ready` route is removed and its session gets `route lost`. A
  session with queued messages calls `prepare` again, which creates a new allocation.
- A `preparing` route stays across a failed allocation (create error, connect timeout, sandbox gone)
  while its attempt deadline remains, except a classified permanent creation failure, or a create
  error that exhausts the attempt budget (one create retry per attempt): both fail the preparing
  routes at once, the permanent one with its classified reason and the exhausted budget with
  `sandbox_create_failed`; the Sandbox DO creates a new allocation for the remaining cases. At the
  deadline the route fails.
- Provider adapters preserve structured admission causes. Only actual `insufficient_credits` fails
  as `billing_blocked`. Native meter outages retry with the ten-second pause for one minute, then
  fail as `billing_unavailable`. The Sandbox DO persists the admission deadline, fenced by route
  attempt, before calling the provider. A hanging admission uses the same deadline. Successful
  admission and terminal admission failures clear it. Nonbilling create failures clear it.
  Other retained values are fenced by route attempt. The alarm retains the deadline across restart. Later startup retries receive a fresh admission budget. `stopping` clears the admission
  deadline and stays on the existing creation retry path. Only `meter_unavailable` results
  (network/5xx, throttling and recoverable conflicts) and admission timeouts retain the admission deadline. Error text or an HTTP 4xx
  alone never proves permanence. Proven local invalid/unsupported configuration fails as
  `invalid_configuration`; Vercel's local REST validation kinds, not remote status codes, establish it.
- A permanent error applies only while its allocation is still current and `creating`. It fails
  preparing routes through the normal fenced route notification/message settlement path, without
  waiting for physical cleanup. An owned physical ref enters the allocation owner's existing stop
  ladder, retaining unconfirmed evidence; no ref follows the existing failed-create transition.
  Late-create/hello fences and Vercel billing admission remain unchanged. A new message starts a fresh
  attempt when the condition clears; failed routes never automatically retry permanent errors.
- `stopped` is a routing state. When the stop ladder ends without provider confirmation, the stop is
  logged as unconfirmed and a later `prepare` may create again. Billing and worktree deletion do not
  read `stopped` as proof of physical stop (see below).

### Route state (per session)

`preparing` → `ready` → `failed`. Each preparation attempt has a deadline that outlasts its
own steps in sequence (sandbox create, wrapper first connect and hello, snapshot restore with
the clone fallback, Kilo runtime start, session import), including one create retry, one
snapshot launch retry (a stop confirmed within 4 minutes, then its own launch bound) and one retry each of the last
two steps. Environment snapshot builds run separately. An attempt starts when a route enters
`preparing`: the first `prepare`, a `prepare` after `failed`, or a
re-prepare after a wrapper restart. A repeated `prepare`, a reconnect or a new allocation inside the
attempt keeps its deadline. Setup commands keep their own per-command limits, and how many run is
configuration, so the attempt deadline is their aggregate stop: a preparation whose setup work
together outlasts the attempt fails as `preparation_timeout`.
Environment-build status reports this same timer as `sessionPreparationBudgetMs` for setup warnings.

`prepare` returns the route view that the Sandbox DO would notify: `ready` only when the route is
ready and the wrapper is connected, `reconnecting` when the route is ready but the socket is down,
otherwise `preparing` or `failed`. The Session DO acts on this return value exactly as on a
notification, so a lost notification never leaves it waiting.

| Event                                                                         | Effect                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepare`, no route                                                           | Add route `preparing`; send `session.prepare` once connected.                                                                                                                                                                                                                                                                                                                                    |
| `prepare`, route `failed`                                                     | New attempt with a new deadline.                                                                                                                                                                                                                                                                                                                                                                 |
| `prepare`, route `preparing` or `ready`                                       | No change; return the current view.                                                                                                                                                                                                                                                                                                                                                              |
| Wrapper progress                                                              | Forward to the session.                                                                                                                                                                                                                                                                                                                                                                          |
| Allocation enters `creating`, `starting` or `stopping`                        | Notify each preparing route of the sandbox step (`sandbox_create`, `sandbox_start`; a create retry or a pending stop adds a detail). `prepare` and `status` return the same step while the allocation is in one of those states (`creating`, `starting`, `stopping`, `stopped`).                                                                                                                 |
| Wrapper `session.ready`                                                       | `ready`; notify.                                                                                                                                                                                                                                                                                                                                                                                 |
| Wrapper `session.failed` (while preparing, or later when Kilo is unavailable) | `failed`; notify.                                                                                                                                                                                                                                                                                                                                                                                |
| Deadline while `preparing`                                                    | `failed` (`preparation_timeout`); send `session.release` to cancel preparation; notify.                                                                                                                                                                                                                                                                                                          |
| Socket lost                                                                   | Notify `reconnecting`. Route state unchanged.                                                                                                                                                                                                                                                                                                                                                    |
| `hello`, same `wrapperId`                                                     | Notify `ready` again for ready routes; send `session.prepare` again for preparing routes.                                                                                                                                                                                                                                                                                                        |
| `hello`, new `wrapperId`                                                      | Ready routes → `preparing`; notify `route lost` (`agent_restarted`); send `session.prepare` again.                                                                                                                                                                                                                                                                                               |
| `release` (session deleted)                                                   | Remove the route; send `session.release`.                                                                                                                                                                                                                                                                                                                                                        |
| `cancelWorkspace(sessionId, requestedAt)`                                     | Workspace Stop during preparation. A fresh call retires every route that exists now, persists each retired session's `workspace_stopped` payload before deleting the route, notifies the Session DO, and stops the allocation when no newer route remains. The Sandbox alarm replays unacknowledged payloads. The same `requestedAt` is idempotent and preserves routes that started afterwards. |

On wrapper connection, the Sandbox DO resends `session.release` for failed routes. This cancels
preparation that continued while the wrapper was disconnected.

### Forwarding

- `deliver`: if `connected` and the route is `ready`, write one `session.prompt` frame per message and
  return `sent`; otherwise return `not_ready`. A frame counts as sent when the socket write succeeds.
- `abort` and answers: write if connected, else drop and return `not_connected`.
- Wrapper frames for a session (events, outcome, route progress/ready/failed) are sent to that
  Session DO through one Sandbox-owned in-memory dispatcher. There is no durable notification
  outbox, receipt, replay reconciliation or second event log. Reconstruction starts with an empty
  dispatcher; notifications remain best effort.
- The dispatcher retains at most 1,000 entries and 8 MiB of serialized UTF-8 notification envelopes,
  including routing identity and active entries. At most four session lanes run concurrently, with one active notification
  per session. Eligible session heads are selected round-robin, not by draining one session first.
- The existing two-second notification deadline starts at enqueue, including queue wait and all
  retry attempts. A queued entry that expires is removed without a Session RPC; a selected
  entry uses only the remaining budget. Deadline/retirement cancellation bounds local transport
  work, not proof that an already-started remote RPC was cancelled.
- Compatible adjacent pending event batches for the same session coalesce in event order, retaining
  the oldest enqueue time/deadline. Coalescing never crosses a route transition or outcome. Retained
  earlier events precede that session's outcome; transitions from different attempts remain distinct.
- At capacity, evict the oldest pending event traffic before critical route/outcome notifications.
  Active work is not evicted. If only critical work remains, drop the newest incoming notification
  rather than overwrite a retained transition. Critical work has the same finite capacity and age
  budget. Four slow lanes can exhaust a fifth session's budget: fairness is not guaranteed delivery.
- Loss is an internal bounded aggregate by cause (capacity, expiry, failure, retirement, wrapper),
  with dropped count/bytes, maximum queue age and at most one safe session-identity sample per cause.
  Counters saturate and diagnostics flush at most once per two-second window, retaining no payload
  or per-session loss history. `events_dropped` is internal wrapper-loss evidence only, not a Session
  notification or a public stream marker; unknown wrapper-loss bytes/age are recorded as zero.
- Notification work stays outside the Sandbox operation queue and never gates heartbeat processing,
  allocation alarms, provider stop or socket reconnect. Completion, dropping and session/worktree
  release retire queued references; retirement aborts any remaining local retry budget for that lane.
- Terminals keep the current topology: the Sandbox DO forwards only the terminal connect request;
  the browser and wrapper terminal sockets are bridged by the Session DO (`terminal-bridge.ts`).

### Activity, idle stop and provider lease

The wrapper heartbeat (every 5 s) carries `active`. Each Kilo process owns a native
session supervisor that observes every session before Cloud route filtering, including
unrouted sessions, subagents and autonomous continuations. Its running or stopping
executions keep compute active independently of accepted Cloud messages and UI selection.
Preparation, bounded prompt delivery, actual optional finalization, and finite completion-transport
waits also contribute. A native drain waiting only for user-blocked work adds no wrapper compute activity.
The 2-minute delivery budget excludes legitimate serialized command/summarization waits
described below. A follow-up waiting behind a serialized command adds no compute activity of
its own; the command's live native execution decides it. An accepted UI turn alone is not activity.

Terminal presence and browser-to-PTY input do not contribute activity or renew the provider
lease. Recent terminal input is tracked for diagnostics only. An interactive terminal without
an agent turn lets the sandbox stop after the applicable idle window, even if terminal input
continues. This is the intended trade-off, not a regression: terminal-only workloads must not
keep a sandbox alive indefinitely.

A session blocked only on questions or permissions does not need compute. Pending requests
are tracked separately; answering one does not clear another, and an independent runnable
tool still counts. A parent waiting on a blocked child can sleep, while another working
session or descendant retains compute. Once a connected sandbox has had no activity for
1 minute, the next inactive heartbeat stops it if all routes are unattended. A sandbox
with at least one interactive origin (`cloud-agent-web`), a route still preparing,
no routes, or an unreadable stored origin keeps the 10-minute idle window. Unrecognized
or missing origins are unattended. The Sandbox DO derives this policy from its routes
without a cache.

The 1-minute rule is checked only on an inactive heartbeat, never on a disconnect or
reconnect. The existing allocation idle backstop (10 min), heartbeat deadline (45 s),
reconnect window (90 s), and provider lease (11 min) are unchanged. Active heartbeats
refresh `lastActivityAt` and renew that provider lease (`ensureLeaseAtLeast`). Accepted `hello`
and heartbeat frames still update `lastFrameAt` for liveness; inactive heartbeats do not refresh
activity or renew the lease. A reconnect also updates liveness only: it does not reset `lastActivityAt`,
extend the existing idle window or renew the provider lease.
Native supervision does not schedule future wakeups after compute has stopped.

### Billing, credentials and deletion

These keep their current owners and evidence; the rewrite ports them, it does not redesign them.

- Compute billing follows the physical container lifecycle (`metered-billing-lifecycle.ts`), not
  the routing state. A controlled native stop confirms the running boundary immediately before
  successful destruction. Settlement includes idle runtime until that boundary. A failed destroy
  leaves measurement active. An already-stopped container retains its last confirmed measurement;
  later discovery does not charge the unobserved period. Pending stop segments remain unchanged on replay.
- A native budget stop notifies the Sandbox DO with the exact allocation reference. The Sandbox DO
  rejects stale references and applies `stop-requested` with `billing_blocked`. The container sends
  this notification outside the heartbeat queue and does not wait for physical stop. The durable
  billing block and two-minute force stop remain the safety net. An unreadable meter verdict keeps
  the existing safety stop but reports `billing_unavailable`; it does not claim a credit shortage.
- Native admission denial and budget stops carry customer-safe payer, balance and minimum details.
  Failed route and message rows retain these optional details. Stream delivery and replay use the
  same shared schema. The existing compute billing card shows the payer's recovery action. A new
  message after credit recovery can resume the same session; earlier failed messages stay final.
- The Sandbox DO reconciles the current wrapper's stored compute policy on a 30-second cadence.
  A confirmed `billing_blocked` result enters the allocation's existing stop ladder and closes
  the wrapper socket with code `4402`. Allocation state fences forwarding and activity renewal.
  Unavailable policy reads remain non-enforcing; message admission retains its own checks. The
  read shares the serial queue with frame handling, so it is bounded by half of
  `wrapper.heartbeatAckTimeoutMs`: a slower read is abandoned as unavailable rather than holding
  back the acknowledgement the wrapper watchdog waits for.
- The Sandbox DO mints the wrapper launch credential and owns one canonical Git/Kilo grant per
  compatible credential scope in DO SQLite. Route rows reference that owner rather than storing
  writable grant copies. Compatibility requires the same user, organization, worktree/directory,
  repository authority, targets, provider/physical binding, containment and backing authorization
  class. A scope cannot replace a legacy backing token with a modern delegated token. A checkout
  directory in a negotiated shared allocation uses exactly one credential class: if another grant serves the joining
  route's directory with a different runtime-proxy presence (modern vs legacy, either direction), the
  join fails closed before any prepare frame, recorded as the distinct `mixed_credential_class`
  diagnostic stage. Existing allocations retain the repository-only mixed-class allowance for isolated
  runtimes. Other incompatible scope or directory reuse fails without changing the surviving grant. A modern worktree scope
  adopts one canonical runtime-proxy handle shared by its members: the first prepare mints through its
  requesting member and each joiner copies that string. A pre-adoption per-session scope, which has
  stored member rows but no accepted entry at this fence, cannot enter a shared allocation and fails
  with `scope_handle_conflict`. Existing allocations bypass adoption and this guard, so siblings can
  join and refresh credentials during deployment. Only a new allocation can enable sharing.
  A shared allocation admits at most 32 member roots per worktree; an extra joiner fails `workspace_setup_failed`
  without touching incumbents. It serves contained outbound credential lookups (`resolveCredential`),
  runtime proxy authorization and Vercel network policy as today. Grants last 4 hours. When less than
  1 hour remains, `deliver` re-issues the grant with freshly selected Git and legacy Kilo material and
  sends them in a `session.credentials` frame before the prompts; the wrapper installs them into the
  running route and Kilo runtime. The Sandbox DO alarm renews a ready route's grant in the same
  window without a message, so a long execution does not outlive its grant. Renewal keeps the
  sandbox-visible handle and aliases, so Kilo does not restart, and it is not activity. A failed
  renewal keeps the route while its grant is valid and retries after 5 minutes, once for all members
  of a shared worktree scope; at expiry the routes fail `workspace_setup_failed`. Modern
  runtime-authorized sessions use one runtime proxy handle per worktree scope, shared by every
  member of the scope, on Cloudflare Sandbox, Cloudflare Containers and Vercel instead of a Kilo
  capability wrapping the registration token. The Session DO owns the
  current delegated token and its renewal; registration credentials are route configuration, not
  authority to reuse a create-time delegated token. Grant renewal does not renew delegation.
- Repeated preparation, new preparation attempts and warm renewal reuse the canonical grant's
  aliases. Renewal refreshes backing material and expiry without revoking credentials installed in
  a busy runtime. The contained resolver and Vercel policy use this same canonical grant set.
  Prepare, renewal and runtime-handle binding apply the candidate provider policy before publishing
  the candidate grant; policy failure leaves the previous owner unchanged and sends no new
  credentials. A valid previous grant remains usable; an expired grant fails the affected route.
- Current-generation 2 storage may still contain pre-canonical serialized route grants. After the
  generated schema migration, initialization retires these snapshots rather than guessing which
  sibling's aliases the existing runtime and checkout installed. It also retires a credential-bearing
  ready route whose canonical owner is missing. Scope retirement, failed route state and the physical
  stop obligation are written atomically before serving calls. The existing stop ladder starts from
  the allocation alarm; initialization performs no provider calls and does not invent a new state,
  generation or compatibility flag. Ready sessions receive `lost(agent_restarted)`: accepted work
  fails, queued work can reprepare. Preparing sessions receive `failed(agent_restarted)` and their
  pending work fails explicitly. Credential sources remain available for a fresh user send/prepare,
  which starts a new attempt on the replacement allocation. Old aliases/modern handles are denied
  immediately by DO resolution and the modern facade. A legacy backing credential already injected
  by Vercel's existing network policy can remain usable until the physical stop removes that
  allocation; constructor retirement is not proof of policy revocation or physical stop and makes
  no synchronous provider calls. The existing stop ladder owns that physical cleanup,
  and new scopes retain normal shared legacy membership and worktree-scoped modern authorization.
  Already canonical storage reconstructs without this retirement.
- Release removes only that route's membership, native ingestion/export permissions and modern
  handle. The shared aliases and runtime survive while another member remains; the last member
  retires the grant. A Vercel revocation-policy failure still stops the physical sandbox fail closed.
  Route failure is not release: it retains shared scope material, while a failed modern route cannot
  obtain a runtime authorization fence. Physical replacement retires scope material through the
  allocation hooks and rebinds preparing routes before sending credentials to the new wrapper,
  without resetting attempt deadlines or starting a sandbox merely to obtain credentials.
- Organization membership gates every organization-attributed grant. Preparation, the wrapper
  rebind after a restart and a warm renewal all issue through the same path, which reads the session
  owner's current membership of the grant's organization first. That membership is the direct
  membership row that session creation also requires, not the wider read predicate: an inherited
  parent-organization role keeps the session readable but does not authorize a grant. Grant
  authority therefore stays no wider than the authority to start the session. None of the three
  paths sends a grant or a `session.credentials` frame to a non-member. A read that answers "not a
  member" is proof: preparation and the rebind fail the attempt with `workspace_setup_failed` stage
  `organization_access_revoked` and do not retry it, and a warm renewal retires the route at the
  Sandbox DO on the path that proved the loss, so the route, its grant and the wrapper path go and
  the wrapper receives `session.release` instead of the route continuing on the grant it already
  holds. An unreadable membership denies the grant on every path, because a failed read is not
  evidence that the grant is still allowed. One unreadable read is a single observation, so an
  issuance reads again inside the grant issuance bound; only an exhausted read denies. A renewal
  then keeps the five-minute retry, and a preparation or rebind fails the attempt with
  `workspace_setup_failed` stage `organization_membership_unavailable`, so the deny is
  distinguishable from a grant-mint fault. Personal sources carry no organization and skip the
  read.
- Organization access revocation (`POST /internal/streams/close`, sent when a member is removed)
  releases each of that member's matching sessions at the Sandbox DO in addition to closing their
  client sockets: the route row, its organization-attributed grant and the wrapper path go, and the
  wrapper receives `session.release`, ending organization-scoped execution instead of letting it
  run to grant expiry. One session's failed close does not skip the remaining sessions of the same
  member, and matching closes run in waves of eight. A slow release for one session therefore does
  not spend the caller's budget before the other sessions of its wave start. A later grant renewal
  that proves the loss retires that session's route from the Sandbox DO itself, so the same end does
  not depend on the close call. A session that holds no route at that sandbox owns nothing there:
  its release changes no policy, keeps the shared rules of the other sessions and sends no wrapper
  frame.
- Worktree deletion commits the authoritative ingest content removal before runtime cleanup, then
  attempts every journaled runtime location. Missing runtime history or an unconfirmed provider
  stop returns the logical deletion as successful with `cleanup: 'pending'`, retains the deletion
  journal and runtime locations and writes no completion tombstone. A retry of the same worktree
  resumes that journal; only confirmed cleanup of every location writes the tombstone and returns
  `cleanup: 'complete'`. Pending cleanup is explicit and requires a retry; no background reconciler
  is implied.

### Environment snapshots

Scope: `workspace_*` routes on `cloudflare-containers` whose directory is the isolated path
`/workspace/app` and whose session was admitted with a repository environment. Sessions never
publish environment snapshots. One `EnvironmentBuild` Durable Object per environment ID builds, publishes and serves the
snapshot (`src/environment-build/`); see `.specs/cloud-agent-session.md` "Environment snapshots".

- **Availability.** Environment snapshot builds and restores are available to every owner. Repository
  authorization still applies. Personal GitHub and GitLab environments are supported. Bitbucket
  builds require an organization-owned environment because managed Bitbucket repository access is
  organization-scoped.
- **Reference.** For an origin under the `include-web-defaults` profile policy, session preflight
  looks up the owner's one environment for the repository and stores
  `{ environmentId, owner, repository, configurationRevision }` on the session metadata and on the
  route (`routes.environment`). Its saved sandbox allocation becomes the first saved candidate,
  ahead of the repository override and the owner default. A client-supplied reference or
  allocation is dropped. Worktree chats inherit the reference.
- **Candidate.** At `runCreate` the Sandbox DO uses a snapshot only when every preparing route waits
  at `/workspace/app` with the same environment, revision and owner, and a route carries the
  credential user (`environmentLaunchCandidate`). The candidate also carries the admitted
  environment's build command count from the route spec. An environment without build commands
  starts from the image without a lookup. An environment with build commands starts only from its
  snapshot; routes on different revisions fail as `environment_snapshot_required`. When no
  environment snapshot can serve the start at all (a provider without snapshot support, such as
  Vercel, or a route on a retired shared sandbox that is not at `/workspace/app`), rebuilding would
  not help: the start fails at once as `environment_snapshot_required` with that reason on the
  `sandbox_provision` step, not the `environment_snapshot` step, so clients offer no build link.
  Build commands never run in a session.
- **Progress.** The decision is its own preparation step, `environment_snapshot`, so its detail
  stays in the completed timeline after `sandbox_start` reports.
- **Lookup.** The Sandbox DO calls `resolveSnapshot` once, bounded at 15 s and by the launch
  deadline, outside its serial queue, and retries one transient failure. It never waits for a build.
  The coordinator answers with the published descriptor when it is eligible (same scope, current
  runtime ABI, revision not newer than the session's, under the 29-day lifetime) and with the
  replacement admission: `admitted`, `active`, `not_needed` or `skipped` (backoff, container limit,
  another build). An older revision or an age-stale snapshot (4 days) stays usable while its
  replacement builds.
- **Required environment.** When the admitted environment has build commands, a timeout, an
  unavailable coordinator, a missing snapshot, a build in progress, a failed build or backoff
  blocks the start as `environment_snapshot_required`. The failure detail names the state and the
  build; `environmentId` and `buildId` are logged with `snapshot_start_blocked`. The web client
  offers "View environment build", which opens the session environment's build panel, when the
  latest attempt failed at the `environment_snapshot` step. The start never falls back to the image.
- **Image rollout.** A published snapshot from an earlier base image stays usable until its
  eligible lifetime ends. It is stale and admits an automatic replacement build. The runtime ABI
  must match; a snapshot for another ABI is incompatible, so an environment with build commands
  blocks until its replacement publishes. The coordinator reads the current image from the
  builder's container DO.
- **Start.** `launch` receives `snapshot: { snapshotId, baseImage }`. An earlier-image snapshot is
  restored and the provider receives the current image identity, because a container snapshot
  restore does not use the old image and startup installs the current runtime over the disk.
  `launch` returns `startSource` (`repository` or `image`). The progress detail names the snapshot
  capture date and time in UTC, the changed environment settings, an earlier base image and the
  real admission outcome.
- **No fallback.** Each snapshot launch attempt has its own 5-minute bound
  (`DEADLINE_MS.repositoryStartup`): the first ends at the create deadline, which starts at create.
  A failed or timed-out snapshot start stops that container and, after a confirmed stop, retries the
  same snapshot once. The retry moves the allocation's create deadline to a new 5-minute bound,
  renders a new startup command and artifact grant for that bound, and reports "Retrying the
  snapshot start" on the snapshot step. A slow first attempt therefore never uses up the retry. A
  container wedged in a snapshot start can take minutes to destroy, so the stop repeats with the
  stop ladder's pauses for up to 4 minutes (`snapshotRetryStopMs`). After the first unconfirmed
  stop, the snapshot step reports "Waiting for the failed sandbox to stop". A stop that is not
  confirmed in that bound fails the start. A permanent reason (expired, missing, image mismatch,
  provenance, or a provider that started the image instead) fails at once and asks to rebuild the
  environment.
  A repeated transient failure asks to send the message again, and to rebuild only if the failure
  repeats. Neither failure allows the session to continue from the base image.
  A wrapper that connected during the launch receives no
  preparation until the launch reports how the container started. A failure never changes the
  published snapshot.
- **No legacy capture.** A wrapper that predates this change may still send `workspace.capture`;
  the Sandbox DO answers `workspace.captured` with `ok: false` at once. The `REPO_SNAPSHOTS` index,
  repository keys and route `repo_key` are removed.
- **Builder.** A build runs in its own `sbx-` container DO named `environment-build:v1:<envId>`
  (`standard-4` when setup commands exist), billed and capacity-checked like an isolated session.
  Its main process is `kilocode-environment-builder.js` under the runtime Bun, not the supervisor.
  The container starts without the runner endpoint or credential in its env, because a snapshot
  keeps the start configuration; the container DO writes them to
  `/run/kilocode-environment-build/runner.json` by exec, and the builder deletes the file once
  read. It reads its input from `/environment-build/:envId/:buildId/input` with that per-build
  HMAC credential (input only while the build is `preparing`; no route accepts it after the build
  ends), reports events and its result
  over the same authenticated routes, clones the default
  branch into `/workspace/app`, runs setup with the directory HOME and `KILO_ENVIRONMENT_BUILD=1`
  (setup commands may use the rest of the build deadline), removes credentials and
  reflogs, and writes the workspace stamp. Start commands never run in a build. The coordinator records the capture as issued before it
  calls the platform, captures, publishes when the build revision is still current, and stops the
  builder. Heartbeats from reports renew the build lease; a builder silent for 90 s is lost.
- **AWS builder SCM.** Display progress does not grant or revoke repository access. After setup descendants stop,
  the builder calls `POST /environment-build/:envId/:buildId/retire-scm` with its runner credential.
  The coordinator persists retirement before acknowledgement. The builder then cleans the workspace.
  The EC2 adapter captures the data volume after a clean stop. Publication requires acknowledged retirement.
  Cancellation and terminal states deny SCM access even when the builder never sends retirement.
- **Command policy.** The leading `environmentSetupCommandCount` setup commands are the
  environment's build commands. They run only in the environment build, so the wrapper skips them on
  every session start. The remaining setup commands (request-supplied and profile) run as
  `session_setup`, then `startCommands` run as `start`, on a fresh start and an environment snapshot
  start. A re-prepare that keeps every prepared root unchanged and only adds roots does not run
  them again: the commands already ran in that workspace, and a start command would launch a
  second process beside the first. A re-prepare that removes a prepared root, changes a root's
  branch, or adopts or re-clones a root it had already prepared runs them again, because that
  workspace is no longer the one the commands were run on. Every list is non-fatal: each failure
  (kind, index, redacted command text, exit code or timeout, bounded redacted output tail) is
  collected, the next command still runs, and
  `session.ready` reports up to 20 as `commandFailures`. The Sandbox DO logs kind, index, exit
  code, termination reason and elapsed time, plus a diagnostic identity derived from the redacted
  command already in that frame: its length, the failure kind for exit 2, 126 or 127, and a fixed
  program label only when the first word is a known tool. Those fields group similar failures, not
  exact commands: different commands with the same program, kind and length share a group, and an
  unknown tool stays unnamed. No command text, output or digest is logged. The Sandbox DO also
  stores a note of at most 2000 characters for the route's attempt. The first prompt delivered
  after that preparation carries the note in its
  server-owned `context`, ahead of any existing context, which is never cut to make room; the note is consumed only after that prompt is handed to the wrapper.
  The Session DO records each command step under the `session_setup_commands` or `start_commands`
  phase, labelled with the kind and redacted command text; clients derive one row
  per failed step, with a link to its output in the preparation drawer. A workspace tail restore runs no commands.
  A snapshot of an older revision is not re-set-up: changed setup commands take effect after the
  next build.
- **Lifetime.** The platform keeps an unused snapshot for 30 days and has no list or delete API in
  this release, so a superseded snapshot is unreferenced rather than deleted.
- **Runtime selection.** Environment builders always use the `runtime-free` image and downloaded
  startup. Snapshot enrollment controls builder access independently of session startup selection.
  Builds are unsupported without a downloaded runtime-free deployment and a published runtime release.
  Existing all-in-one snapshots are incompatible and trigger replacement builds. Already-running
  allocations retain their recorded startup identity until replacement.
  Downloaded startup uses the current runtime installer and its named builder or supervisor target,
  including on snapshot restore. The installed control bundle includes the builder. A downloaded
  launch can install a newer compatible runtime over a snapshot. The artifact read grant travels in the installer
  command and expires at the startup deadline. A restored session supplies a new command and its
  own credentials. Native snapshot retention of start configuration still needs deployed validation.

### Environment setup sessions

- Grouped metadata MAY carry `environmentSetup: { runId, environmentId, role }`
  with role `setup` or `verification`. Preflight sets it; clients cannot.
- `setup`: accepted only from a non-authority internal-key `prepareSession`
  with `environmentSetupRunId`, verified against
  `cloud_agent_environment_setup_runs` (owner match, open status, draft equals
  `requestedEnvironment.id`). The session may resolve its draft environment.
  This role uses full network access with egress auditing for setup discovery,
  even when the draft is restricted. It requires a Cloudflare Containers allocation.
- `verification`: accepted only under a Cloud Agent authority whose
  `environmentSetup` claim matches `verificationOf.runId` and
  `requestedEnvironment.id`, and whose parent workspace authority recorded the
  same binding from the setup session. The child resolves the draft and its
  network policy instead of inheriting the parent workspace's policy.
- The agent can read the discovery audit through `get_environment_draft` and
  cite setup or verification audit records when requesting hosts. Pending host
  requests block verification. Discovery alone cannot satisfy the completion gate.
- The workspace MCP grant adds `environmentSetup` to `cloudAgentAuthority`
  only for the workspace created by the setup session.
- Drafts cannot be built into environment snapshots. Setup and verification
  sessions run the draft's setup commands during session preparation.
- When an environment applies and the resolved egress mode is `allowlist`,
  the environment's required hosts are added to the allowlist.
- `getSession` exposes the admitted environment revision, the latest
  preparation outcome, and the workspace egress policy. A command failure
  fails the verification preparation outcome without preventing the session
  from starting. A setup authority can use `getEgressAudit` for the setup
  session or a direct child.

### Workspace tail snapshots

Workspace snapshots are private filesystem checkpoints for trusted registered `worktree_*`
workspaces. `workspace_*` identifies a Cloud Agent session, not the workspace.
`WORKSPACE_SNAPSHOT_IDS` is a comma-separated allowlist of user or organization IDs;
matching either enrolls the owner. `*` enrolls everyone; empty or unset enrolls no owners.
Production sets it to `*` to enable snapshots for everyone eligible below.
Standalone sessions never capture or restore tail snapshots.

`src/control-plane/sandbox/workspace-snapshot.ts` owns identity, publication and selection.
The Sandbox DO stores the workspace descriptor and the current allocation binding in
Drizzle SQLite. Ownership includes workspace ID, user, organization, sandbox ID and canonical
workspace directory. The source allocation only records capture provenance.
Legacy `session_disk_snapshot:v1` and `session_disk_allocation:v1` records are discarded lazily,
without converting ownership or stopping the live allocation.

Isolated Cloudflare Containers and AWS EC2 sandboxes qualify. A sandbox serves one workspace only.
A workspace can contain several sibling sessions with one shared runtime and HOME.

- **Capture.** Aggregate wrapper compute activity includes preparation, native child executions and pending
  turns. The separate negotiated `heartbeat.workspaceBusy` signal excludes active terminals
  from capture without extending compute activity or the provider lease. The existing sandbox alarm schedules capture after one minute idle;
  the existing shutdown deadline stays unchanged. Capture runs outside the serial queue, once per
  idle period. Failed capture is best effort. Publication checks allocation, connection, workspace
  binding, all ready route attempts, activity and the durable mutation generation.
- **Freshness and deletion.** Delivery, answer, abort, terminal admission, preparation, active
  heartbeats and session release fence the capture generation (`workspace_snapshot_fenced`); they
  never delete the descriptor. Publication rejects a capture whose generation changed while it ran,
  so a torn disk is never published and the previous consistent snapshot stays. Only a newer
  successful capture, workspace deletion, or the user's explicit "Start fresh" removes the
  descriptor (`workspace_snapshot_descriptor_removed`). Session deletion keeps the workspace
  snapshot. Current credential grants and native request authorization exclude deleted members
  after restore.
- **Cold startup.** When a descriptor exists, the workspace tail is the only startup source.
  Selection validates ownership, enrollment, provider, startup mode, image class and the 30-day
  lifetime. Cloudflare requests a restore with the captured handle and current image identity.
  The published Cloudflare snapshot contract binds a snapshot to its image.
  EC2 validates the connection and storage layout. The host mounts the restored EBS volume before the wrapper starts.
  A descriptor that cannot start (malformed, ownership or runtime mismatch, expired,
  provider unsupported, a permanent or repeated provider failure, or a wrapper failure in the
  restore step) fails the route as `workspace_snapshot_start_failed` with a specific detail that
  names the capture time; a possibly transient failure (image lookup, repeated provider error) also
  says a new message retries. The subtype is user-actionable and does not page. The descriptor is kept and nothing falls back to the environment snapshot or the image. Only confirmed
  provider restore adds `spec.workspaceSnapshot: { workspaceId, directory, sourceAllocationId }` to
  authorized route frames. Every later sibling receives the same provenance. Registration rejects
  supplied provenance. A wrapper without the `workspaceSnapshots` capability fails the restore.
  One failure keeps its own cause: a wrapper HEAD-read timeout inside the restore step reports
  `commit_read_timeout` (when the launch opted in) instead of `workspace_snapshot_start_failed`.
  The recovery record, the "Start fresh" offer and the no-relaunch behavior are unchanged.
- **Start fresh.** `getWorkspaceSnapshotRecovery` returns the descriptor's capture time only when
  the session's route failed a tail start on the current allocation. `removeWorkspaceSnapshot`
  deletes the caller's own workspace descriptor only while that recovery state exists, fences
  pending capture and clears it; it is idempotent. A newer capture clears the recovery state, so
  removal never discards a descriptor newer than the one that failed. When the failed allocation is
  still live, removal stops it, so the next start uses the environment snapshot or the image on a new
  sandbox. Both are authenticated tRPC procedures forwarded through the Session DO.
- **Preparation.** The wrapper validates workspace ID, directory and source allocation stamp.
  It preserves local refs, commits, index, dirty/untracked/ignored files, HOME and native databases.
  It skips environment adoption, checkout, setup and start commands, and older file recovery.
  Nothing that start commands launched is running after a resume; the agent starts what it needs.
  The snapshot
  holds only the disk: like an environment snapshot, restore applies the current credentials,
  env, secrets and MCP configuration from the route before accepting work.
  Existing native sessions are reused when their record names this workspace directory; a record
  that names another directory takes history-only recovery, as Kilo v2 already requires.
  Missing native sessions use history-only recovery.
  A re-pointed record keeps the fields the import body can carry, including the wider shapes a record
  may hold: the import accepts a summary that carries file diffs and a revert that carries a patch
  diff, and the record read back returns the patch diff unchanged and each diff entry with its file,
  additions, deletions and status. The import body cannot carry the record's own `metadata`, `agent`,
  `model`, `path`, `cost` or `tokens`: it accepts those keys and silently drops them. A re-point
  therefore clears the stored value of each. The record's own `slug` is carried: the import body has
  a `slug` field, so a re-point keeps the share URL naming the record's own slug.
  The native import also cannot carry a session permission ruleset or a session `metadata`, so both
  obligations are remembered in one marker file per session beside the wrapper's durable state:
  `$HOME/.kilo-control/rulesets/<encoded session id>.json` holds `{ permission?, metadata? }`,
  either obligation may be present alone, and the file is deleted when neither remains. A marker
  that holds a bare JSON array is read as `{ permission: array }`, which is the shape the earlier
  code wrote. `agent` and `model` stay cleared on purpose: every prompt sends its own agent and
  model from the route payload, so the stored pair is a mirror that no turn reads. `path` is not
  restored either: no wrapper code reads it, and the import leaves it empty.
  The marker goes down before the import commits the row, and the ruleset is applied right after the
  metadata restore. Writing the marker before the import is what makes the guarantee hold: a marker
  written only after a failed apply would leave a window where the process dies between the import
  and the write, and the committed record then owes a ruleset and a metadata that nothing remembers.
  The record's own `permission` is authoritative: when the marker and the record both hold a
  ruleset, the record's set is the one applied, because the marker exists only because the native
  import clears the row, and it is a durable copy of an obligation rather than a second source of
  truth. The marker is rewritten before the import and only when it does not already name what the
  record carries, so a directory that refuses the write cannot fail a route whose obligation is
  already recorded. A rewrite that fails fails the route retryably with the record untouched, so the
  retried prepare makes the same comparison again. A rule that only the marker held is dropped
  rather than applied: the record's authenticated permission is the state of the session, and this
  module is its only writer through the native API. Once the record's set is applied, the marker is
  reduced to what is still owed and removed when nothing remains, so a rule the record does not
  carry is not left behind as a standing obligation.
  The wrapper restores `metadata` right after the import and before it applies the ruleset, because
  metadata holds the session goal a user sees: a ruleset that cannot be applied throws, and the
  next prepare settles that obligation without running the create path again, so a restore placed
  after the apply would never reach the record. A metadata restore that fails is logged and does
  not fail the route: the record is already committed, the metadata carries no authorization
  decision, and the obligation stays recorded so the next prepare retries it.
  The record's own `metadata` is authoritative in the same way its `permission` is: the wrapper
  supplies an owed value only where the import left the record empty. The update replaces the whole
  value and the server normalizes what it stores, so a record that carries a value may hold a newer
  goal than the copy the marker kept, and writing that copy back would revert the user's own goal.
  A marker obligation the record already satisfies is dropped without a write.
  Every prepare settles both obligations through `settleOutstandingRuleset`, before the probe and
  again after a successful history restore; a settle that finds no record leaves the marker in place
  for the create path, which applies what it owes to the record it imports. A create path whose
  marker already covers what the record carries does not rewrite it.
  The ruleset is cleared only after the apply succeeds, and the apply is skipped when the record
  already holds every rule, because the native update appends rather than replaces; a marker that
  cannot be cleared is therefore not a failure, since the next prepare finds the stored rules and
  does not repeat them. The marker ends with the record it describes: a worktree deletion removes the
  marker of each session it deletes, because no later prepare can apply a ruleset to a record that no
  longer exists. A release does not remove it, because release only stops the session and the record
  survives with its obligation. A record that still names another directory never satisfies the
  obligation, because the rules it carries belong to that directory; the marker waits for the record
  the import re-points, and the settle first replaces the marker's metadata copy with that record's
  own value, because the re-pointing import clears the column and that read is the last that can see
  it. A marker that owes only a ruleset still takes that value. The remembered ruleset and a
  record's own permission are parsed as rulesets before use: a value that is not a ruleset is never
  applied and never becomes the record's grants, because a ruleset widens what the agent may do. A
  marker that is present but not a ruleset fails the prepare with a permanent session-import reason
  instead of reading as nothing owed, since reading it as nothing owed would drop rules the record
  never received.
  The marker directory is created `0700` and tightened to `0700` when it exists, and the file is
  `0600`. There is no fallback to a shared temporary directory: a process without a home
  directory cannot name the store, so recording or reading an obligation fails retryably instead of
  reading as nothing owed, and forgetting one does nothing. The `0700` directory and the `0600` file
  are defence in depth only while the wrapper and the agent share one uid inside the sandbox; a real
  boundary needs wrapper-owned state outside any location the agent can write, which is a
  sandbox-level change.
  A record whose own permission is present but not a ruleset fails the create path the same way,
  before the import, and the record is left unchanged: no rules are applied, so a later prepare in
  the same allocation reads that record again and fails the same way until the record is replaced.
  The settle path refuses a record that names the route directory and carries such a permission in
  exactly the same way: it sends no update, keeps the remembered ruleset because the record is left
  unchanged, and fails the prepare. A record under another directory is still treated as absent, so
  the marker simply waits for the import to re-point it. Both entry points therefore refuse, rather
  than prepare a route whose record lacks the rules it owes.
  A marker or session read that cannot answer fails the prepare as retryable and sends no permission
  update, because the retried step reads the same durable state and the native update appends. A
  marker that cannot be written before the import fails as retryable too, because no record is
  committed yet; a marker that reads but is not a ruleset, and a record whose permission is not a
  ruleset, fail as the permanent session-import reason. The message names the store path and the
  underlying cause in the wrapper log only — the marker path for a marker that cannot be
  interpreted, the record's id for a record whose permission is not a ruleset — while the session
  frame still carries the session-import reason with no detail. A settle whose permission update
  fails fails retryably and reports the same session-import reason, because the marker is intact and
  the retried step reads it again. An apply or a settle interrupted by the step budget's abort
  reports the abort rather than the permanent or retryable ruleset classification, so the step keeps
  its own classification and retry budget, and the marker stays for the next prepare.
  New chats and later siblings share that runtime and directory without resetting files.

  On a shared-workspace Kilo v2 runtime start without a workspace snapshot, the wrapper also preloads
  the five most recently updated root chats from that workspace's ownership ledger. Their native
  histories import in parallel with the requested chat before preparation reports ready; existing
  native sessions are reused. Preloading runs once per live runtime, never restores transcript file
  patches, and never attaches routes or starts turns for those chats. Owner, organization, workspace
  membership, and a non-deleting workspace are checked on discovery and sibling history reads.
  The discovery authorization covers its exact chat IDs for at most ten seconds on that wrapper
  socket and route attempt; later reads recheck the ledger, so revocation can lag by at most that window.
  Preloading has a ten-second best-effort budget; an import gets one retry, and a failed or timed-out
  preload does not fail the requested chat. Other chats still restore on demand. Kilo v1 chats
  always restore on demand, so history-only warmup cannot suppress their saved file patches.
  Cancelling a caller stops its wait immediately, but its import lock remains until the underlying
  harness open settles. A queued requested open keeps its own inputs and cancellation deadline.

- **Diagnostics and retention.** Existing diagnostics report workspace, requesting session,
  allocation, capture time, selected source and skip/fallback reason. They never log handles,
  credentials or file contents. Replacing a descriptor makes the previous artifact unselectable;
  it does not delete the provider artifact. Cloudflare retains snapshots for 30 days after creation
  or their last restore, and each restore resets this TTL. Disk snapshots do not preserve running
  processes, terminals or memory. Ship compatible wrapper and Worker before enrollment.

### Workspace artifacts

Each workspace's Sandbox DO owns the artifact index. The stable sandbox ID is the address and the
workspace identity, so sibling sessions share one index and one `/artifacts` folder. The index
lives in the Sandbox DO SQLite database. `workspace_artifacts_revision` in `storage.kv` holds the
monotonic revision.

| Table                        | Columns                                                                                        | Notes                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `workspace_artifacts`        | `relative_path` (PK), `object_key`, `content_hash`, `size_bytes`, `content_type`, `updated_at` | Normalized `/`-separated path; hash is hex SHA-256 |
| `workspace_artifact_orphans` | `object_key` (PK), `queued_at`                                                                 | Objects to delete from R2                          |

`object_key` is `<sandboxId>/<uuid>` in the private `WORKSPACE_ARTIFACTS_BUCKET`. Each upload
uses a new key. An object carries `contentType` and `customMetadata: { sandboxId, sha256 }`.
A replaced or deleted object becomes an orphan row in the same transaction as the index
change; a rejected upload leaves its reservation's orphan row for the alarm. A KV record
`workspace_artifact_reservation:<objectKey>` holds `{ sandboxId, expiresAt, sizeBytes }`.

**Reservation lifecycle.** `reserveWorkspaceArtifactUpload` validates the path and size,
checks file and byte quotas and bounds queued orphan records, then returns a new object
key. It inserts the orphan row and writes a reservation with a 10-minute TTL
(`WORKSPACE_ARTIFACT_RESERVATION_TTL_MS`). Expired reservations still count until the sweep removes
their orphan rows. An unexpired reservation is an upload in flight that already holds bucket
storage: at most `WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS` (8) may exist, and their declared
bytes count against the byte quota. Exceeding either returns `busy` (route `429`), which the
wrapper treats as a backoff. The Worker streams the request body to R2 with the declared SHA-256 and
`onlyIf: { etagDoesNotMatch: '*' }`, verifies the stored size equals `Content-Length`, then calls
`commitWorkspaceArtifact`. A failed stream calls `releaseWorkspaceArtifactReservation`, which frees
the in-flight slot and leaves the orphan row for the sweep.

- A commit needs the unexpired reservation and its orphan row. It reports an unchanged hash,
  queues the previous object of a replacement, removes the reservation and orphan row, upserts
  the index row and increments the revision.
- A missing or expired reservation returns `reservation_missing` or `reservation_expired`; the
  route maps both to `503`. The alarm claims leftovers after a 60 s minimum and the 10-minute
  reservation grace, and deletes them in batches of 100.
- `deleteWorkspaceArtifact` and `deleteWorkspaceArtifactForUser` require `expectedHash` and return
  `deleted`, `absent` or `hash_mismatch`. Only a match queues the object and increments the
  revision. The user path has no wrapper-liveness check and works offline.
- Exclusive workspace deletion and standalone session deletion call `clear()`, which queues every
  entry, removes the index rows and lets the same alarm sweep the objects.

**Storage lifetime.** Saved artifacts survive sandbox stops and individual chat deletions in a
workspace. There is no application-level upload-age expiry or automatic Cloud Agent session expiry.
See the [rollout gate](../../../ENVIRONMENT.md#cloud-agent-services) before removing the old R2 rule.
Limits are 50 MiB per file, 500 MiB and 1,000 files per workspace, 1,024 path bytes and 16 segments.
Dot segments, `node_modules`, `__pycache__` and `venv` are excluded.

**Change notification.** After a real revision change, the Sandbox DO dispatcher enqueues
`{ kind: 'workspace_artifacts', payload: { revision } }` for every route in the workspace. The
Session DO `onWorkspaceArtifactsChanged` persists `cloud.workspace.artifacts.changed` with
`entityId: workspace-artifacts/<revision>` and broadcasts it. Duplicate revisions are ignored.
Delivery is best effort; clients also refetch on view open, focus and reconnect.

## 7. Wrapper

### Connection

- A new wrapper advertises optional `heartbeatAck: true` in `hello`; the Sandbox DO echoes it
  in `welcome` only when offered. It sends `{ type: 'heartbeat_ack' }` after applying each valid
  heartbeat from the current bound allocation/connection. Invalid, unbound, stale and terminal
  allocation frames are not acknowledged. Negotiation lives in the socket attachment across hibernation.
- Only a negotiated welcome starts the wrapper's 15 s acknowledgement deadline. Each acknowledgement
  resets it; other frames do not. Expiry detaches/fences the socket and schedules the existing
  reconnect backoff independently of close delivery. Old socket messages and callbacks cannot affect
  the replacement. Explicit recycle clears timers, detaches the old socket and reconnects immediately
  without waiting for close. Shutdown cancels all timers permanently. This does not restart Kilo or change billing.
- Older v2 DOs strictly reject the capability-bearing hello. If still awaiting welcome after 1 s,
  the wrapper sends the original hello on the same socket. A legacy welcome enables periodic
  heartbeats without an acknowledgement deadline; old wrappers receive neither the optional field
  nor acknowledgement frames. Duplicate hello on a bound socket is ignored.
- A wrapper that redacts named secrets advertises optional `redactsNamedSecrets: true` in `hello`; the
  Sandbox DO stores it on the socket attachment like `heartbeatAck`. Encrypted secrets ride only the
  DO-private credential source (`encryptedSecrets`) and are decrypted into the frame. A secret-bearing
  `session.prepare` carries the names as frame-only `secretEnvKeys`, never written to the route row; a
  frame with no secrets omits the field and stays valid for a version-3 wrapper. A secret-bearing
  prepare is never sent to a wrapper that did not advertise the capability: the attempt fails
  `workspace_setup_failed`. Worktree chats inherit their source chat's profile, environment, and
  secrets and share its directory runtime and HOME. Separate worktree directories retain separate
  runtimes; read-only Bitbucket reviews carry no profile secrets, like the withheld MCP snapshot.
- A wrapper that accepts profile instructions advertises `x-kilo-runtime-instructions: 1` on the
  WebSocket upgrade. The Sandbox DO retains this capability in the socket attachment across
  hibernation and omits `runtimeInstructions` from both `session.prepare` and `session.attach` for
  older wrappers, whose strict schemas reject the field. Stored workspace instructions are unchanged.
- Profile instruction cleanup removes only files tracked in `$HOME/.kilocode/profile-instructions.json`.
  Invalid entries are skipped individually without losing ownership of valid entries. Restored HOMEs
  from wrappers predating this manifest retain untracked rules, including stale profile rules: their
  filenames cannot distinguish them from setup/user-created rules, so cleanup does not infer ownership.
  A missing or malformed JSON manifest likewise cannot establish ownership. Re-materializing an enabled
  profile rule tracks it for subsequent cleanup.

- Connect, send `hello` (`wrapperId`, `allocationId`, protocol version), wait for `welcome` or
  `shutdown`. On `shutdown`, permanently close the connection and exit with code 0, even when the
  rejection arrives before `welcome`. Terminal admission rejection must not become an HTTP 401
  reconnect loop. The wrapper passes the signed launch envelope as its bearer unchanged.
- Reconnect forever with backoff from 1 s to 30 s plus jitter. Never exit because the connection
  failed. SIGUSR1 closes and reopens the connection (existing test hook).
- Each connect attempt, from socket creation through `welcome` and the outbox flush, is bounded by
  30 s so a hung upgrade or welcome cannot consume the Sandbox DO's 90 s reconnect window. A socket
  error, a failed write or a write to a socket that is no longer open ends the socket immediately and
  schedules the reconnect backoff without waiting for close. Reconnect keeps the same `wrapperId`;
  transport loss never restarts Kilo.
- While disconnected, keep outbound frames in one bounded buffer (1,000 frames and 8 MiB of serialized
  UTF-8). At capacity, evict the oldest event frames first, then the oldest `session.progress` frames
  (display-only; they never change route state). Route transitions (`session.ready`,
  `session.failed`), outcomes and request results are never evicted: if only they remain, reject the
  newest incoming frame and log its type. An event frame never evicts progress, and nothing is
  evicted for a frame that cannot fit anyway. Every dropped event frame is counted in one
  `events_dropped` frame sent to the Sandbox DO as internal loss evidence. It has no public
  marker/Session forwarding contract.
- After `welcome`, the wrapper writes `events_dropped` and then the buffer in order, removing each
  frame only after its write succeeds. It reports itself connected (and starts heartbeats) only after
  the whole flush succeeds; a failed flush is a failed connect attempt and keeps the unsent suffix.

### Preparation (`session.prepare`, idempotent per session)

The route `directory` is the working directory (cwd): where Kilo starts and setup runs. The frame's
optional `roots` list the git roots, one for each repository of a V2 environment
(`{ directory, repoFullName, git: { url, platform }, branch, branchMode?, baseBranch?, baseSha? }`,
no credential). Every root is the route directory or a path under it. A frame without `roots`
(every V1 route, and any frame from an older Worker) has one root at `directory`. With one root the
cwd is that root. With several, the cwd is `/workspace`, which is not itself a git root: it is never
emptied, stamped or checked out. Setup runs there and can write into it.

With `roots`, checkout uses each root's own `branch`, `branchMode`, `baseBranch` and `baseSha`,
never inheriting those fields from the route. Only the launch repository's root carries the stacked
base; other roots keep their configured branches without that base. Without `roots`, checkout uses
the route-level branch and base fields for the single root at `directory`.

The wrapper owns the step timeouts and retries. Clone, checkout, restore and stamp run once for
each root, in order. The clone and restore bounds are totals for the whole preparation, not for each
root, so a slow second repository still fails with its own subtype before the Sandbox DO's route
attempt deadline:

| Step                                                                                                         | Bound                                                                                  | Retry                                                                            |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Clone or fetch                                                                                               | 6 min total for all roots                                                              | Network errors: 3 attempts with backoff                                          |
| Use a prepared repository (`restore`)                                                                        | 2 min total for all roots                                                              | Network errors: 3 attempts; failures preserve the workspace and fail preparation |
| Checkout, branch restore                                                                                     | In the clone budget                                                                    | No                                                                               |
| Setup commands                                                                                               | Current per-command limits; once, at the route directory, after every root is in place | No; a failure fails preparation                                                  |
| Kilo runtime start                                                                                           | 2 min                                                                                  | 1 retry                                                                          |
| Kilo session: use the one Kilo has on disk; if missing (new sandbox), restore from the snapshot; else create | 2 min                                                                                  | 1 retry                                                                          |

Each step sends progress. With several roots, the `detail` of a clone, checkout or restore line
starts with the repository (`acme/web: ...`). A failure is logged with the repository name, while
the `session.failed` frame keeps its closed step and subtype. Long steps also send a short,
throttled `detail` line within the step (git clone and checkout percentages, clone retries, session
history loading); the detail is display text, not route state. A route already prepared in this
process (checkout present, Kilo session open) returns `session.ready` at once. A `session.prepare`
for a failed route starts fresh, including a new Kilo restart budget.

Every in-sandbox git process authenticates through the platform's read-only credential helper
(`scripts/kilo-git-credential`, pinned by `SYSTEM_GIT_CONFIG_ENV`), which reads the per-session
credential record in the runtime home. That covers the wrapper's own clone and fetch, the Kilo CLI
and the workspace terminal, including a token a route is given without a platform. `origin` is
therefore always the canonical credential-free URL: a copy of a worktree never carries the
credential, and a credential-bearing `origin` (from an older workspace or chosen by the agent) is
rewritten to the same URL without userinfo. A credential refresh rewrites the record; the next git
command picks it up.

Environment builds use the same pinned helper and a record in their fixed HOME during clone and
setup. Pre-capture cleanup verifies removal of that record before the build can report ready;
caches and toolchains remain available to sessions restored from the environment.

Repeated preparation for the same attempt shares its pending result. A new attempt cancels the old
preparation and waits for it to finish before starting. Release cancels clone, fetch, setup and start
commands, and commit reads. Commit reads, Git origin normalization, and Git commands that remove
credentials before an environment snapshot have a 30-second limit per command.

Eligible managed GitHub HTTPS preparation clone and fetch, and only those invocations, pass two
invocation-scoped options together: `proactiveAuth=basic` so the first request carries the existing
control alias from the helper, and `followRedirects=false` so every redirect fails instead of
letting Git reattach the alias to a redirected request. The credential remains the existing control
alias; the only credential flow is contained resolution, repository-authorized redemption, and the
bounded Retry-After handler. Every redirect fails the operation, including a same-origin redirect
from a renamed or transferred repository, so the caller must use the current direct repository URL.
The options are command arguments, not Git config.

#### Workspace stamp

Every root of a prepared workspace carries `.git/kilo-workspace.json` (`{ allocationId, commit }`;
beside the root when there is no repository). The route directory of several roots has none. The
reader also accepts the older `capturedAt` and `generation` fields. At `session.prepare` the wrapper
decides from the filesystem alone, for each root:

| Found                         | Meaning                                | Work                                    |
| ----------------------------- | -------------------------------------- | --------------------------------------- |
| No `.git`                     | Image start                            | Clone, checkout, setup, stamp           |
| `.git`, no stamp              | A preparation that did not finish      | Reuse the clone: checkout, setup, stamp |
| Stamp from this allocation    | A sibling session or a wrapper restart | Nothing                                 |
| Stamp from another allocation | A restored environment snapshot        | **Adopt**                               |

The workspace is `same` (`session.ready` reports `workspace: 'same'`, with no setup) only when every
root has a stamp from this allocation. Otherwise a `same` root is left as it is, the others are
cloned, checked out or adopted, and setup runs once, at the route directory, for the whole
workspace, followed by the start commands. The stamps are written after setup, one for each root, so a root cloned before a later failure has
none and the retry reuses its clone.

Adopt preserves each prepared root and selects the route's starting ref explicitly:

1. Point `origin` at this route's canonical, credential-free URL.
2. `fetch --prune`. An explicit branch starts from its current remote ref, not a cached local branch.
3. Resolve the remote default only for a new session branch or a working branch that has not been pushed.
4. Check out the target directly, without an intermediate checkout or deleting other local branches.
   Review refs retain their dedicated fetch and checkout path. Set the git author.
5. Run the setup commands once for the workspace, skipping only the environment's commands when
   every root came from its snapshot (see "Setup skip" above), then the start commands, then write the stamp of each root.

Git failures retain the directory, dependencies, setup changes and original stamp. Network failures
use the bounded git retry policy; missing branches, authentication failures and checkout conflicts
fail preparation without cloning. Checkout never forces away conflicting setup changes.
The Kilo session step is unchanged: the builder starts no Kilo runtime, so nothing stale shadows the
restore from session-ingest. HOME of a `worktree` runtime is `/home/<sha256(directory)>`. The
builder uses the same path for any environment (`environmentWorkspace` decides it for both, so a
one-repository V2 build and session both run at `/workspace/<leaf>`), so caches that setup wrote
(`~/.cache`, toolchains) are present after restore. An
allocation that keeps `runtimeIsolation: per-session` keeps its per-session HOME under
`$TMPDIR/kilo-worktrees`; the log uploader reads both roots. `session.ready` reports
`workspace: 'cloned' | 'same' | 'adopted'`.

Before starting Kilo, materialize the session's profile skills (including companion files) into
`HOME/.kilocode/skills`. Custom agents and Kilo commands use a profile config file under HOME,
selected by `KILO_CONFIG`, so large prompts and templates do not enlarge the process environment.
Chats in one worktree share this HOME and runtime. Worktree chats inherit their source chat's
profile, so every member materializes the same collections; registration does not isolate them.
Preparation replaces stale profile artifacts from restored homes, and credential refresh retains
the same profile config path. Read-only Bitbucket reviews withhold these collections, matching
the legacy profile restrictions.

### Prompts and turn outcome

- `session.prompt` is submitted to Kilo with `messageID` = `messageId`, in arrival order, also while
  a turn runs. A prompt turn uses `prompt_async` after attachments are materialized. `/compact`
  calls Kilo session summarization. Other command turns use Kilo's command endpoint. While Kilo
  restarts, prompts wait in a per-session inbox. The wrapper publishes Kilo's command catalog as
  `commands.available`.
- Credential installation records the refreshed Kilo environment before Git maintenance, without
  restarting Kilo itself. The turn owner authorizes an idle credential restart only when no turn
  on that runtime exists, including pending attachment materialization/submission, finalization and
  shared siblings. After native idle/PTY inspection, the runtime rechecks that authorization and
  the inspected client identity, then reserves retirement synchronously before yielding. A prompt
  received after reservation waits for the replacement rather than receiving a retiring client.
- Commands and summarization keep sequential wrapper submission: later messages may wait for the
  current command/summary HTTP response before reaching Kilo. This wait is accepted and is not a
  remediation blocker or a requirement for a Kilo/SDK change. A later message waiting behind a
  dispatched command/summary Kilo has already observed and still supervises does not consume its
  2-minute prompt-delivery budget; that budget stays current while the wait holds, so it does not
  expire the instant the response clears. The native 20-minute no-progress bound applies while
  executing; its clock pauses during user waits, and the 12-hour wall-clock cap still bounds
  the wait, not the batch: the follower starts a new native execution once the response clears, so a
  batch spanning several executions can outlive the accepted backstop and fail `no_outcome`. A command
  that is not currently observed, or a plain prompt, still expires as a stuck intake.
  Ordinary prompts still reach Kilo during model execution through `prompt_async`. Kilo owns its
  native queue and execution; the wrapper must not add a shadow native queue or concurrent HTTP to
  bypass command ordering.
- A summary's HTTP response can overtake its `session.turn.close` on the feed. Later messages
  therefore also wait until the summary's completed close is processed, directly or through a
  reconciled idle, so that close cannot complete newer work. The wait adds no compute activity.
  While the summary's native execution is live, its supervisor bounds the wait. After that, the
  2-minute delivery deadline bounds it, paused and refreshed by a memory hold like any delivery
  wait. A close that does not arrive in time fails `prompt_failed`.
- For Kilo v2, a root completed close triggers one completion request only when all received prompts have already
  dispatched. It captures the prompt tail, submission promises, client, and native process identity.
  It first awaits those submissions. An observed prompt whose HTTP response remains pending gets a
  continuous 2-minute delivery allowance after root execution ends. Live execution and memory holds
  pause that allowance; duplicate closes do not reset it. This finite HTTP wait adds compute activity.
- For the Kilo v2 harness, native completion requires both `output: true` from
  `POST /api/rpc/kilocode.session-drain/drain` and the processed
  `rpc.kilocode.session-drain.drained` event (adapted to `session.drained`)
  with the same session, token, runtime key, and process identity. Each retry registers a fresh token
  before dispatch. Root errors remain authoritative during this wait. Interrupted and error closes
  settle a turn only after the supervisor reports no live root execution. `session.drain.interrupted`
  has no drain token and cannot settle a Cloud turn; the captured drain request owns its HTTP result.
  A retired client's response cannot complete work through a replacement process.
- The Kilo v1 harness does not expose drain. It retains main's completed-close
  reconciliation: the same execution must become idle before optional finalization starts, and
  that close cannot complete a newer received prompt.
- One 10-second transport grace bounds a missing half of the v2 pair once either half arrives.
  Before that, foreground-idle snapshots cannot establish full-tree idle: background jobs and
  completion notice delivery can still be running. Native drain, not the snapshot, owns that wait.
  A pending drain with no foreground executions keeps the allocation active for those native jobs;
  a live user-blocked tree retains its normal idle policy.
  When neither half has arrived and no publication cleanup transport budget applies, the quiet drain
  is bounded by the wrapper's `noProgressMs` (20 minutes). Foreground work clears that timer;
  a later quiet phase starts a new timer. On expiry, the wrapper interrupts native work, starts
  interrupted-turn finalization, and reports `completion_quiet_drain`. Other drain failures still
  report `completion_unconfirmed`.
  The first half never extends an armed deadline. Feed gaps preserve that deadline and the
  publication cleanup transport bound.
  Drain disables Bun's socket idle timeout for this request only; a quiet HTTP connection does not
  prove native work stopped. Three transient attempts, with 1-second and 2-second backoff, exhaust
  with an unconfirmed-completion warning. Each retry only waits for native work again; it does not
  submit another prompt. Fresh tokens fence late responses and markers from earlier attempts.
  Native work retains the supervisor's execution bounds. Each failed attempt logs its number,
  elapsed milliseconds, classification, and a bounded, redacted error/cause chain. HTTP/marker pair
  timeouts also name the missing half and native feed gap. The sandbox-local HTTP transport is
  separate from the wrapper-to-Worker socket.
  Unconfirmed completion reports `completion_unconfirmed`, which maps to this user message:
  "The assistant finished its reply, but session completion could not be confirmed. Send a new
  message to continue." It retains the `wrapper_no_output` report and callback classification.
  It never reports `no_outcome`, and does not claim full-tree success.
  The Worker backstop still uses `no_outcome` for runs that send no outcome.
- The wrapper names the last received Cloud `messageId` in its outcome. It does not reconstruct
  successful outcomes from idle snapshots. Compact's own close reconciliation only releases its
  delivery barrier; an ineligible close cannot later become completion for a queued follower.
- Outcome frame: `sessionId`, `status`, optional `reason`, `lastMessageId`.
  - `completed`: an eligible completed close received native confirmation (paired drain for v2,
    completed-close reconciliation for v1), publication policy
    finished, optional finalization settled, and the captured received-prompt boundary is still current.
    `session.idle` and a `superseded` turn-close are not completion signals. Native drain proves
    tracked work ended, not that it succeeded. The wrapper does not copy Kilo's native prompt queue.
  - `failed`: Kilo reports a final error; native execution exceeds 20 minutes without real
    progress or the separate 12-hour wall-clock cap; Kilo restarts after real progress or
    a second time; prompt delivery fails. The native supervisor chooses `no_progress` or
    `execution_limit` once, settles accepted messages with that reason, then performs a
    bounded tree abort. A `no_progress` stall in Kilo's model retry loop (a `retry` status
    since the last progress, in the execution or a descendant it stops) settles as the
    assistant failure Kilo was retrying, such as a rate limit, not as `no_progress`. Kilo
    sets `retry` only from its model-provider retry policy, so retry text the classifier does
    not recognize settles as `provider_unavailable`, never `unknown`. Stopping remains compute
    activity until cancellation is confirmed; unconfirmed cancellation uses the existing
    runtime restart owner. A later native abort
    event cannot overwrite the outcome or settle a newly queued message.
    A `superseded` turn-close is Kilo handing off to a queued follow-up, so the native
    execution and both of its clocks continue into the next turn. Follow-ups therefore cannot
    extend a run past 12 hours from its start; if no turn follows, the next idle snapshot
    finishes the execution.
    Assistant text/reasoning changes and actual tool output/state changes are progress.
    User input, repeated parts, metadata, busy/retry status and transport heartbeats are not.
    Useful descendant progress advances its ancestors, never unrelated roots. User waits and a
    memory hold of the Kilo runtime (see Kilo supervision) pause only no-progress time;
    overlapping pauses count once. Silent running tools have no exemption. The hard cap
    includes user waits. A tool's own shorter timeout can still interrupt it earlier.
    Without a current Cloud turn, a routed native deadline emits an existing `session.error` event
    for replay/UI without inventing a message ID or rewriting the prior outcome.
  - `cancelled`: the turn was aborted.
- For v2, one completion runner performs paired native confirmation, publication checks, auto-commit, then
  condense. It keeps only the latest eligible replacement request. Receiving a prompt invalidates
  old success before attachment materialization, but does not overlap finalizers. After each await,
  the runner checks its captured admission boundary. An old auto-commit cannot start condense after
  that boundary changes. The wrapper emits `finalizing` only after native proof. Each optional
  operation has its own 3-minute budget. Its failures warn; its timeout never aborts the Kilo session.
  Optional errors remain warning-only while newer intake is undispatched. After newer work dispatches,
  native errors retain their fatal precedence. A restart cannot replay already-confirmed user work.
- V2 publication recovery retains its internal HTTP promise and 15-second submission deadline through
  native closes. It uses one recovery allowance without changing the Cloud message identity. Abandoned
  recovery skips a whole-session abort if newer intake already exists. Otherwise it reserves a barrier
  in the existing submission chain before aborting the captured client. New intake remains accepted,
  but dispatch waits until cleanup confirms abort and a fresh HTTP/marker pair. Abort gets 10 seconds;
  three post-cancel confirmations get 10 seconds each, with 1-second and 2-second backoff (43 seconds
  maximum). Unconfirmed cleanup warns and fails with the completion-unconfirmed message; it never
  releases dispatch through an uncertain abort. Only known cleanup interruption signals are suppressed.
  Successful cleanup releases the barrier and re-arms confirmation from the original eligible close
  when no newer intake exists.
- A GitLab code review carries a trusted publication target, derived at launch from the credential
  repository's merge request IID and the issued grant's project path. Its summary is posted directly
  with `glab`, so the wrapper's recovery signal is a completed `bash` (v1) or `shell` (v2) tool whose
  own command is one canonical `glab api --method POST` to the target merge request's notes, or a
  `--method PUT` on one of its notes, exiting 0. Quoted paths and backslash-newline continuations are
  accepted, and the JSON body may come from `--input <path>` or a `--input -` here-doc whose body is
  never read; a compound shell line, trailing command, read-only call, discussion, redirect or
  another project or merge request keeps no signal. A missing signal buys the same single 15-second recovery prompt as
  GitHub, with GitLab wording and no GitHub tool name. A rejected or timed-out submission and an
  unverified summary warn with stable, countable text and continue ordinary finalization; the command
  text is never logged or persisted. GitHub behavior and its MCP-based verification are unchanged.
- Native deadline and quiet-drain failures are reported immediately. The wrapper parks later prompts
  while interruption is pending, even without auto-commit, and suppresses cancellation errors from
  that runtime until a new root turn opens. With auto-commit enabled, the wrapper commits and pushes
  only after confirmed cancellation, a ready queue and an idle root, using the normal repository and
  branch rules. Condense does not run. This cleanup has a three-minute budget, keeps the heartbeat
  active, and does not consume the parked prompts' delivery deadline. Stop, session release, wrapper
  shutdown and worktree deletion cancel it.
  Unconfirmed cancellation warns and fails parked prompts without dispatching them. A root that is
  still running skips auto-commit with a warning; abrupt sandbox loss cannot guarantee a commit or
  push. Cleanup never changes the original failed outcome.

### Kilo supervision

`session-supervisor.ts` owns native execution state and deadlines, independently of
`turn.ts`, which owns Cloud admission, ordered delivery and outcome emission.
`turn-completion.ts` owns v2's single completion runner, native proof, optional operations and cleanup.
V1 keeps its completed-close finalization in `turn.ts`.
`kilo-runtime.ts` owns one supervisor per actual process lifetime through
`runtime-activity.ts`. `main.ts` composes their aggregate heartbeat.

For v2 completion, an established feed ending or being replaced in the same process is a feed gap. Before the runtime
marks observation lost, each turn records its root's live execution and the live execution ids in
the root's tree. The gap makes no decision: native proof waits, and Cloud prompts park while the
runtime is suspected. A publication recovery submission does not park; the decision below treats
it as dispatched work. The first reconcile of the same process after the loss decides the gap:

- The root's execution at the loss is still live: nothing can be hidden, and the turn continues.
- The root was idle at the loss: the gap is benign if every execution in its tree is still live,
  because nothing ended that could wake the root, if every observed prompt was covered by a seen
  `completed` root close, and if any dispatch that no observation or close showed is still running
  at the root. An idle root with observed work and no seen close lost that close.
- Otherwise, or if observation was already lost when the gap began, dispatched work that no native
  proof covers fails with a history-incomplete warning. If a seen completed root close covers the
  latest prompt, it uses the completion-unconfirmed message, not `no_outcome`. Without that close,
  it retains `no_outcome`. Snapshots and new tokens cannot recover missed final errors.

A snapshot that began before the loss does not decide the gap. A restart decides instead of the
gap, so a crash that ends the feed first still gets restart resubmission and its specific reason.
Opening failures and intentional retirement do not issue the notification. Queued-only intake and
already-confirmed work during optional finalization are not failed. A newer dispatched prompt after
an accepted proof is unconfirmed work again. Three edges remain. A missed root error followed by a
queued follow-up under the same execution id completes the turn. A `completed` close that arrives
after a later prompt was dispatched also covers that prompt. A root or child execution that ends on
the new feed before its first reconcile finishes fails the turn under the same gap decision.

The global feed is subscribed before a bounded initial snapshot. Reconciliation repeats
on reconnect and every 30 seconds, single-flight with a 10-second request budget. It
covers owned and discovered directories, status, in-flight parts and pending interactions;
newer stream observations fence older snapshots. Reconnecting to the same process preserves
execution clocks. Failed/partial observations preserve known activity briefly and suspend
inactivity decisions. If observations cannot be recovered within the existing 2-minute
window, the runtime sends the existing bounded health request. A failed health probe uses
the genuine-hang recovery path. A healthy probe and meaningful assistant/tool progress
within the last 30 seconds permit continued snapshot retries, with health and progress
rechecked on each 5-second watchdog tick. This extension ends no later than 4 minutes
from the original observation failure; progress and heartbeats never move that deadline.
A healthy runtime without recent meaningful progress, or with observations still failed
at that bound, restarts with an activity-observation trigger, not proof of unresponsiveness.
A successful snapshot ends the observation episode. The existing memory hold takes precedence,
including its bounded expiry and out-of-memory outcome. Snapshot and abort requests,
late events and callbacks are fenced by process/feed identity and cancelled on retirement.
Credential replacement uses the same native activity plus the existing Cloud-work and PTY
protections.

- SSE silence for 30 s: send one health request (`GET /global/health`, 5 s timeout). No answer:
  Kilo is hung; restart it at once. An answer: reconnect the event stream; after 6 reconnects in 2
  minutes, restart Kilo. A reconnected stream gets 12 s to deliver a real event, because Kilo's
  first heartbeat comes 10 s after connect; a stream that stays silent is replaced at the next
  check, 15 s after the reconnect. Kilo sends heartbeats every 10–15 s, so silence means a real
  fault. After a crash, refused reopens can use all 6 reconnects before the process exit
  arrives. When the 6 reconnects took less than the health timeout, the wrapper waits up to that
  timeout for the exit, so a crash restarts as a crash (`agent_restarted`). Local runs on Kilo
  7.6.2 and 7.8.1 show an intermittent hang after a prompt is accepted: Kilo stops emitting, never
  calls the model and does not answer HTTP.
- Tool memory isolation: the workload reserves 1 GiB for the wrapper and keeps the tool cap
  1.5 GiB below the shared workload cap. Kilo has OOM protection. Its tool descendants inherit
  that protection, so the process sweep removes it before attempting tool cgroup migration.
  This adjustment does not depend on migration success and retries for existing group members.
  A failed move must not leave an oversized tool immune to OOM kills at the shared cap.
  Memory allocated before migration stays charged to the original group; server-group memory
  and OOM counters therefore do not identify the Kilo process itself.
- Memory hold: the wrapper samples the shared workload cgroup at every 5 s check. Usage within
  256 MiB of `memory.max` with the `memory.events` `max` count risen since the previous sample
  means Kilo is stalled in reclaim, not hung. Before a hang restart (no health answer, the
  reconnect budget, or failed activity observation), the wrapper then keeps Kilo running and
  decides again at each check; an answer reconnects the stream as above, and failed observation
  keeps reading snapshots. The hold ends as recovered once Kilo delivers events and its activity
  is observable. It ends with the restart as above after two quiet samples in a row while Kilo is
  still unhealthy, or after two minutes; one episode holds at most two minutes. A cap that is full
  of idle page cache does not raise the count, so it does not hold a restart. The cost: a genuine
  hang during real memory pressure waits up to two extra minutes. This permits transient recovery
  but bounds the wait when pressure cannot clear. While held, the runtime's executions
  pause their no-progress clocks, and the 120 s prompt delivery deadline does not run; it starts
  again when the hold ends. Each turn on the held runtime, including one that starts during the
  hold, gets a non-fatal `error` event saying Kilo is not responding while the sandbox is low on
  memory; nothing acts on it. Hold start and end are logged (`kilo_memory_hold_started`,
  `kilo_memory_hold_ended`).
- Kilo process exit: restart Kilo.
- From the detected silence until Kilo is back, new prompts wait in the per-session inbox.
- Restart: kill the Kilo process group and start Kilo. Kilo continues its sessions from its own
  storage on disk. Routes stay `ready`.
- Busy turns on a restarted runtime: a turn with no real progress since it started is submitted
  again, once. Its prompts go back to the front of the inbox in order, with the same `messageID`s
  (Kilo stores messages by ID). No real progress means no tool events, so no tool work repeats. A
  turn with real progress, or one already submitted again, gets `failed`: `sandbox_out_of_memory`
  after a hang restart that ends an expired memory hold, `agent_unresponsive` after any other hang
  restart except one for exhausted activity capacity or healthy failed activity observation,
  otherwise `agent_restarted`.
- That recovery selection occurs only in the restart-completion turn transition. It invalidates
  the retired submission chain and rebuilds the existing inbox in original message order, without
  waiting for held retired HTTP results. Restart-caused transport rejection is recognized by the
  retired client identity even after replacement completes, and cannot independently fail the turn
  as `prompt_failed`. Native application and attachment errors still fail; Stop/release/new-turn
  fencing rejects late effects. Materialization is shared by first dispatch and recovery.
- Only actual resubmission spends the once-only allowance. A turn received during restart whose
  prompts were never dispatched gets its first dispatch without spending it. Recovery preserves
  the turn's existing clocks, progress, user-wait pause and allowance; credential maintenance does
  not reset them, and the runtime stays keyed by its directory rather than by session.
- Budget: 3 restarts in 10 minutes per runtime. After that, routes on it report `failed`
  (`agent_unavailable`).
- Degraded state (event stream reconnecting, Kilo restarting) goes in the heartbeat. The Sandbox DO
  forwards it to sessions as information only.

### Crash resistance

- The wrapper does not exit on disconnect, reconnect failure, Kilo failure or unhandled promise
  rejection; it logs them. It exits only on `shutdown` (exit 0, terminal), SIGTERM (exit 1) or an
  uncaught exception (exit 1).
- The wrapper cannot tell a stray SIGTERM from one the supervisor forwards, so it always exits 1 and
  records `wrapper.lifecycle` `stopping`, not `failed`. The supervisor owns the outcome: a SIGTERM
  sent to the wrapper alone restarts it within the existing budget, while the supervisor's own
  TERM/INT trap forwards SIGTERM and then exits terminally.
- Each Kilo spawn writes a pidfile with PID and process start time. At startup the wrapper kills the
  process groups of stale pidfiles whose PID and start time still match, before it starts Kilo.

### Supervisor

The startup command starts a small supervisor loop that runs the wrapper. After a non-zero
exit it restarts the wrapper with 1 s to 30 s backoff, at most 5 times in 10 minutes. Exit code 0
ends the loop; that is the wrapper's terminal `shutdown` path, while a SIGTERM sent to the wrapper
alone is non-zero and restarts. If the loop gives up, the Sandbox DO `starting` or `disconnected`
timer stops the sandbox.

On the native Cloudflare Containers runtime the container main process is the startup command:
`start()` is issued with the downloaded bootstrap as the entrypoint, which execs
`['/bin/sh', supervisor-path]`
after install. PID 1 identity (`/proc/1/cmdline`) is the issuance confirmation when it is either
argv, bounded by the wrapper readiness deadline. PID 1 identity is not wrapper readiness: the
wrapper socket and the Sandbox DO `starting` timer stay the readiness owner, and no provider poll or
wrapper-child probe is added for that path. Vercel runs the bootstrap against a living PID 1; downloaded startup
installs verified artifacts before it executes the supervisor.

A native attempt that already issued the main process does not start another supervisor when that
process is gone; the persisted `exec_pending` fence is not reset, and the next allocation may start a
new one. Native supervisor exit stops the container, and the Sandbox DO timer still owns stop.
Operational stderr (including the supervisor script's native-gated JSON lines) is native-only and is
not a substitute for the R2 file archive or the diagnostic upload. It also carries the wrapper's
periodic 60 s status line and its normal prepare/outcome/start/exit transitions; those are
native-only and are not an upload substitute either.

## 8. Timers

Each timer has one owner. All values live in one constants module per side. Local E2E may shorten
them through one development-only override.

| Owner                | Timer                                                          | Value                                                                                                                               | On expiry                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session DO           | Queued backstop                                                | From send: reconnect window + one preparation attempt + 3 min                                                                       | `failed` (`preparation_timeout`)                                                                                                                                                         |
| Session DO           | Accepted backstop                                              | 12 h 5 min from accept                                                                                                              | `failed` (`no_outcome`)                                                                                                                                                                  |
| Session DO           | Cloud wakeup                                                   | 10 s minimum, 7 days maximum, due before delegation expiry                                                                          | Admit a platform prompt with a reserved message ID; retry admission every 5 s for up to 2 min                                                                                            |
| Sandbox DO           | Cloud wakeup idle hold                                         | Delays under 10 min: due time plus 30 s                                                                                             | Resume normal idle policy                                                                                                                                                                |
| Session DO           | Sandbox transport pass / best-effort abort                     | 2 s including RPC retries, not scaled                                                                                               | Retain queued intent / return from abort                                                                                                                                                 |
| Session DO           | Queued transport recovery                                      | 15 s, 30 s, then 60 s apart inside one 90 s window of unanswered passes; development-only scaling                                   | Passive status then bounded prepare/deliver; an unanswered pass arms the next one, and the first unanswered pass at least 90 s into the window fails queued work (`sandbox_unreachable`) |
| Session DO           | Queued status check                                            | 60 s while work is queued and no recovery pass is due; development-only scaling                                                     | Passive status; act on a changed view, arm the next check for the same preparing/reconnecting attempt, open a recovery window if unanswered                                              |
| Sandbox DO           | Provider create call                                           | 2 min                                                                                                                               | Retry after the pause below while a route deadline remains                                                                                                                               |
| Sandbox DO           | Native billing admission                                       | 1 min across meter retries, durable per route attempt                                                                               | Route `failed` (`billing_unavailable`)                                                                                                                                                   |
| Sandbox DO           | Provider create retry pause                                    | 10 s after a transient failed create                                                                                                | Create again within the unchanged route attempt; classified permanent errors fail promptly                                                                                               |
| Sandbox DO           | Wrapper first connect                                          | 5 min from launch; includes the `downloaded` install                                                                                | Stop the sandbox                                                                                                                                                                         |
| Sandbox DO           | Unbound wrapper hello                                          | 30 s from socket admission, not scaled                                                                                              | Close candidate only; attachment deadline survives hibernation and participates in the existing alarm even while stopped                                                                 |
| Sandbox DO           | Heartbeat                                                      | 45 s                                                                                                                                | Treat the socket as lost                                                                                                                                                                 |
| Sandbox DO           | Reconnect                                                      | 90 s from the last frame received                                                                                                   | Stop the sandbox                                                                                                                                                                         |
| Sandbox DO           | Route preparation                                              | Sum of one preparation attempt's step bounds (see Preparation)                                                                      | Route `failed` (`preparation_timeout`)                                                                                                                                                   |
| Sandbox DO           | Session notification                                           | 2 s from enqueue including queue wait and RPC retries, not scaled                                                                   | Drop expired queued work before RPC; bounded best-effort loss, existing Session backstop                                                                                                 |
| Sandbox DO           | Idle                                                           | 10 min without activity                                                                                                             | Stop the sandbox                                                                                                                                                                         |
| Sandbox DO           | Provider lease                                                 | Existing lease length, renewed while active                                                                                         | Provider may stop an inactive sandbox                                                                                                                                                    |
| Sandbox DO           | Credential grant                                               | 4 h; re-issued below 1 h by `deliver` or the Sandbox alarm, which retries a failed renewal every 5 min, once per grant scope        | Route `failed` (`workspace_setup_failed`) when the grant expired and re-issue failed                                                                                                     |
| Sandbox DO           | Artifact grant                                                 | `createDeadlineAt` plus first connect                                                                                               | Downloads are rejected                                                                                                                                                                   |
| Bootstrap            | Install                                                        | Until the first-connect deadline, rendered by the Worker                                                                            | Report `deadline_exceeded` and exit                                                                                                                                                      |
| Sandbox DO           | Provider stop                                                  | Existing ladder                                                                                                                     | Log unconfirmed stop; routing state `stopped`                                                                                                                                            |
| Sandbox DO           | Environment snapshot lookup                                    | 15 s, capped by the launch deadline                                                                                                 | Start from the image                                                                                                                                                                     |
| Sandbox DO           | Snapshot launch attempt (workspace or environment)             | 5 min per attempt, 2 attempts with a confirmed stop (repeated 30-s stops, up to 4 min) between; the retry moves the create deadline | Route `failed` (`workspace_snapshot_start_failed` or `environment_snapshot_required`)                                                                                                    |
| Wrapper              | Preparation steps                                              | Section 7                                                                                                                           | Route `failed` with the step reason                                                                                                                                                      |
| Wrapper              | Adopt an environment snapshot                                  | 2 min                                                                                                                               | Preserve the workspace and fail preparation                                                                                                                                              |
| Environment build DO | One build                                                      | 30 min including capture                                                                                                            | Build `failed` (`deadline`); stop the builder                                                                                                                                            |
| Wrapper              | SSE silence                                                    | 30 s                                                                                                                                | Health request                                                                                                                                                                           |
| Wrapper              | Kilo health request                                            | 5 s                                                                                                                                 | Restart Kilo                                                                                                                                                                             |
| Wrapper              | SSE reconnects                                                 | 6 in 2 min                                                                                                                          | Restart Kilo                                                                                                                                                                             |
| Wrapper              | Kilo restart budget                                            | 3 in 10 min                                                                                                                         | Routes `failed` (`agent_unavailable`)                                                                                                                                                    |
| Wrapper              | Native execution without real progress, including silent tools | 20 min excluding user waits                                                                                                         | Bounded tree abort; `no_progress` outcome or routed error, or the retried assistant failure when Kilo is retrying the model request                                                      |
| Wrapper              | Native execution hard cap                                      | 12 h including user waits                                                                                                           | Bounded tree abort; `execution_limit` outcome or routed error                                                                                                                            |
| Wrapper              | Reconnect backoff                                              | 1 s to 30 s, forever                                                                                                                | —                                                                                                                                                                                        |
| Wrapper              | Connect attempt (upgrade, `hello`, `welcome`, outbox flush)    | 30 s from socket creation                                                                                                           | Detach the socket and use the reconnect backoff; Kilo keeps running                                                                                                                      |
| Supervisor           | Wrapper restarts                                               | 5 in 10 min                                                                                                                         | Stop restarting                                                                                                                                                                          |

The Kilo v2 wrapper replaces the native timers only for eligible workspace chats. The Session DO owns one durable pending wakeup per chat and serializes fire, cancel and deletion. A wakeup enters normal message admission with a fixed ID and uses native queue delivery. A later user prompt sees the pending wakeup in the Kilo instruction entry; it does not cancel it. Active `/goal` turns cannot schedule one in v1.

**Wakeup early stop.** Unlike normal idle capture, a sleep-mode wakeup can use the unattended idle window even when an idle sibling has an interactive origin. Early stop still requires at least ten minutes until the wakeup and a fresh published capture. The existing allocation, connection, activity and workspace mutation fences apply. Active sibling work, open terminals, preparation or a rejected capture leave the normal idle policy in place. A short wakeup's hold takes precedence over early stop.

## 9. Failures

| Failure                                                        | Detected by                                                                                | Recovery                                                                                               | Message effect                                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wakeup authorization expired                                   | Session DO                                                                                 | Send a message to continue                                                                             | Wakeup failed; no message admitted                                                                                                                             |
| Wakeup admission retries exhausted                             | Session DO                                                                                 | Send a message to continue                                                                             | Wakeup failed; no message admitted                                                                                                                             |
| Wakeup early capture failed or was fenced                      | Sandbox DO                                                                                 | Keep normal idle policy                                                                                | Wakeup stays pending                                                                                                                                           |
| Transient provider create error                                | Sandbox DO                                                                                 | One retry after a 10 s pause, within the unchanged route deadline                                      | A second create error fails queued promptly (`sandbox_create_failed`)                                                                                          |
| Native billing meter or database unavailable                   | Sandbox DO                                                                                 | Retry within one minute; new message after service recovery                                            | Queued fail (`billing_unavailable`)                                                                                                                            |
| Actual compute credit denial                                   | Provider adapter / existing Vercel billing admission                                       | New message after adding credits                                                                       | Queued fail promptly (`billing_blocked`)                                                                                                                       |
| Native compute budget exhausted                                | Native container through Sandbox DO                                                        | Add credits, then send a new message in the same session                                               | Accepted fail promptly (`billing_blocked`) with payer and available balance                                                                                    |
| Native meter verdict unreadable                                | Heartbeat contract validation through Sandbox DO                                           | Try a new message after billing service recovery                                                       | Accepted fail (`billing_unavailable`); retain the safety stop                                                                                                  |
| Proven invalid/unsupported provider configuration              | Provider adapter                                                                           | New message after correcting configuration                                                             | Queued fail promptly (`invalid_configuration`)                                                                                                                 |
| Wrapper never connects                                         | Sandbox DO, 5 min                                                                          | Stop; new allocation within the route deadline                                                         | Queued fail at the deadline                                                                                                                                    |
| Startup configuration, release descriptor or payload missing   | `startup-selection.ts`, `downloaded-startup.ts`                                            | New message after the configuration is corrected                                                       | Queued fail promptly (`invalid_configuration`)                                                                                                                 |
| Runtime install fails permanently                              | Bootstrap report                                                                           | None until the next message                                                                            | Queued fail promptly (`runtime_<code>`)                                                                                                                        |
| Runtime install fails transiently, or the base is incompatible | Bootstrap report                                                                           | Stop; new allocation within the route deadline, from the image after a restore                         | Queued fail at the deadline                                                                                                                                    |
| Startup report lost                                            | Sandbox DO, 5 min                                                                          | Same as "Wrapper never connects"                                                                       | Queued fail at the deadline                                                                                                                                    |
| Clone network error                                            | Wrapper                                                                                    | 3 attempts                                                                                             | Queued fail (`workspace_setup_failed`)                                                                                                                         |
| Environment snapshot cannot be used (lookup, start)            | Sandbox DO, container DO                                                                   | Start from the image                                                                                   | None; a cold start                                                                                                                                             |
| Environment snapshot git preparation fails                     | Wrapper                                                                                    | Bounded network retries; preserve workspace, no clone                                                  | Queued fail (`workspace_setup_failed`) with classified subtype for git command failures; budget timeouts have no subtype                                       |
| Setup command fails                                            | Wrapper                                                                                    | None                                                                                                   | Queued fail with the command output visible                                                                                                                    |
| Socket drops, wrapper returns                                  | Sandbox DO                                                                                 | Wrapper reconnects                                                                                     | None                                                                                                                                                           |
| Socket down 90 s                                               | Sandbox DO                                                                                 | Stop the sandbox                                                                                       | Accepted fail (`connection_lost`); queued re-prepare                                                                                                           |
| Wrapper crash                                                  | Supervisor                                                                                 | Restart wrapper; routes re-prepared                                                                    | Accepted fail (`agent_restarted`)                                                                                                                              |
| Kilo hang (no events, no HTTP answer)                          | Wrapper, about 35 s; up to two extra minutes while the workload reclaims at its memory cap | Restart Kilo, at most 3 in 10 min                                                                      | Busy turn without real progress: submitted again once; otherwise accepted fail (`agent_unresponsive`, or `sandbox_out_of_memory` when the memory hold expired) |
| Kilo crash                                                     | Wrapper                                                                                    | Restart Kilo, at most 3 in 10 min                                                                      | Same as Kilo hang, but the reason is `agent_restarted`                                                                                                         |
| Dead event stream (Kilo still answers health)                  | Wrapper, after 6 reconnects in 2 min                                                       | Restart Kilo, at most 3 in 10 min                                                                      | Same as Kilo hang (`agent_unresponsive`, or `sandbox_out_of_memory` when the memory hold expired)                                                              |
| Kilo restart budget used up                                    | Wrapper                                                                                    | None until the next message                                                                            | Queued and accepted fail (`agent_unavailable`)                                                                                                                 |
| Kilo final error                                               | Wrapper                                                                                    | None (Kilo already retried)                                                                            | Accepted fail with Kilo's reason                                                                                                                               |
| No real progress for 20 min, including silent tools            | Native session supervisor                                                                  | Bounded tree abort; runtime recovery if unconfirmed                                                    | Accepted fail (`no_progress`, or the retried assistant failure during a Kilo model retry), or routed error without a current turn                              |
| Native execution over 12 h                                     | Native session supervisor                                                                  | Bounded tree abort                                                                                     | Accepted fail (`execution_limit`), or routed error without a current turn                                                                                      |
| Idle 10 min, question pending                                  | Sandbox DO                                                                                 | Stop the sandbox                                                                                       | Accepted fail (`sandbox_stopped`); a later answer is a new message                                                                                             |
| Sandbox gone                                                   | Provider via Sandbox DO                                                                    | New allocation on next `prepare`                                                                       | Accepted fail (`sandbox_lost`); queued re-prepare                                                                                                              |
| Notification lost                                              | Session DO queued status check; backstops                                                  | Status read every 60 s while work is queued                                                            | Queued: act on the Sandbox view at the next check; accepted: fail at the accepted backstop                                                                     |
| Sandbox DO does not answer (RPC error, reset or timeout)       | Session DO transport recovery                                                              | Passes 15 s, 30 s and 60 s apart                                                                       | Queued fail (`sandbox_unreachable`) about 111 s after the first failure; accepted work keeps its backstop                                                      |
| User Stop while preparing                                      | Session DO + Sandbox DO                                                                    | Cancel every chat in the workspace and stop the allocation; a ready route aborts the Kilo session only | Queued and accepted `cancelled`; preparation closes as `preparation_cancelled`                                                                                 |
| Auto-commit or condense fails                                  | Wrapper                                                                                    | None                                                                                                   | Warning event; turn `completed`                                                                                                                                |
| Provider stop not confirmed                                    | Sandbox DO                                                                                 | Logged; next `prepare` may create again                                                                | None; worktree deletion reports incomplete                                                                                                                     |

## 10. Interfaces

Session DO → Sandbox DO (RPC, returns at once): `prepare(route spec)` → route view,
`deliver(sessionId, messages)` → `sent` | `not_ready`, `abort(sessionId)`,
`cancelWorkspace(sessionId, requestedAt)` → stop epoch, `answer(sessionId, reply)`, terminal
create/resize/close/connect requests, worktree-change requests,
`release(sessionId)`, `status(sessionId)` (passive read). Preview resolves off the operation queue:
the Session DO `resolvePreviewTarget()` does a passive read of the Sandbox DO `previewTarget` and
returns provider coordinates; it enqueues nothing (see Preview).

Sandbox DO → Session DO (RPC notifications): `onRoute(update)` where the update is a route view
(`preparing(step)`, `ready`, `reconnecting`, `failed(reason)`) or `lost(reason)`, `onEvents(events)`,
`onOutcome(outcome)`.

Other callers of the Sandbox DO keep their current RPC: contained outbound credential lookup
(`resolveCredential`), runtime credential proxy, worktree deletion, sandbox status.

### Hosted workspace status and deletion

The Worker exposes workspace-keyed `listHostedWorkspaces`, `getHostedWorkspace` and
`getHostedWorkspaceStatus` reads plus the `deleteWorktree` mutation. The reads are passive: they
project stored catalog and journal rows, the Sandbox DO's allocation snapshot, stored per-provider
billing state and the immutable billing-SKU rate. They allocate no compute, prepare no runtime,
admit no work and open no billing interval, so a sleeping workspace keeps its stored state and a
later prompt still wakes it through the normal Cloud path. A workspace reports one compute rate
from its sandbox SKU, never one per hosted session.

Whole-workspace deletion (`deleteWorktree`) is idempotent and runs over the existing worktree
journal; a retry resumes from the recorded manifest and does not use an operation-key ledger. It
fences new prompts and session creation, interrupts active child work and removes every hosted root
and descendant route, transcript and workspace file, including the last root, before recording a
content-free tombstone. The ingest content delete commits before runtime cleanup; if cleanup or the
completion write fails after that commit, the mutation returns the logical deletion as successful
with `cleanup: 'pending'` and retains the worktree journal and runtime locations. A retry of the
same worktree resumes that journal. A completed deletion returns `cleanup: 'complete'`.

Hosted session deletion (`deleteHostedWorkspaceSession`) is the operation-key-ledger path. Its
ingest delete commits before Session DO teardown; if teardown fails after that commit, it returns
the logical deletion as successful with `cleanup: 'pending'` and leaves the operation ledger
`reconcile_pending`. A retry with the same operation key resumes the idempotent teardown and settles
the ledger. A completed deletion returns `cleanup: 'complete'`. For both paths, authorization and
identity failures remain hard failures and are never downgraded to pending cleanup.
`getHostedWorkspaceStatus` reports journal progress while a deletion is in flight. Removing a
workspace from one IDE's Agent Manager is a client-local action: it performs no Cloud mutation, and
only `deleteWorktree` destroys Cloud state.

### Hosted workspace changes and linked pull request

Workspace-keyed `getHostedWorkspaceChanges`, `refreshHostedWorkspaceChanges`,
`getHostedWorkspaceChangeFile`, `getHostedWorkspacePullRequest` and
`getHostedWorkspacePullRequestFile` serve the Cloud change and published-PR
diffs an IDE renders without opening a local checkout. They authorize through
the owner-scoped workspace catalog plus the ordinary organization
membership/scope checks; a guessed or another owner's workspace identity is
`NOT_FOUND`, and a workspace whose organization the caller has left is
`FORBIDDEN`.

A hosted workspace's committed/uncommitted snapshot is stored once per
`worktreeId` under the Sandbox DO and read through any root session, so the
response is independent of the session the caller happens to name and sibling
sessions share exactly one snapshot. The reads are passive: they only touch DO
storage, never call `prepare`, `deliver`, a sandbox wake or billing. A
multi-repository workspace returns one comparison per repository — attributed by
the longest repository `path` prefix — and never a union of files from different
repositories; an unattributable saved file fails closed as `inconsistent`. Every
listed file reports diff/content availability with the saved omission reason, so
an omitted payload never renders as an empty successful diff. The per-file read
is revision-fenced and keeps the session contract's `available`, `omitted`,
`stale`, `no_longer_listed` and `not_captured` outcomes. Refresh preserves the
existing `refreshed` / `offline` / `failed` semantics and the previous durable
snapshot; an offline refresh does not discard saved changes.

The linked-PR leg is addressed only by workspace identity. Cloud resolves the
workspace's cached branch PR from `github_branch_pull_requests` and re-verifies
the live PR with the workspace owner's GitHub App installation credential: the
base and head repositories must be the workspace repository and the head ref
must be the workspace branch. A missing or never-cached PR is `not_linked`; a
repo or head-ref mismatch is `unverified` and exposes no PR data. When the
installation cannot read the PR but a connected-user credential would, the
result is the distinct `credential_required`; the connected-user credential is
never spent on these reads. A live head that moved relative to the webhook
cache is normal publication progress and is served with `cacheStale`; a head
that moves between live verification and the files fetch returns `stale` with
no mixed-revision file data. GitHub authorization, rate-limit, not-found and availability
failures stay distinct (`github_access_denied`, `github_rate_limited`,
`pull_request_not_found`, `github_unavailable`) and never look like an empty
PR. The PR file list discards patch text while accumulating its bounded summary,
bounds every GitHub request with a timeout, and keeps a short-lived per-isolate
index keyed by the verified head so repeated file reads fetch only the page
that holds the path. The per-file patch is fenced by `expectedHeadSha`,
returning `stale`, `not_listed` or `provider_omitted` rather than synthesizing
a patch.

Bootstrap → Worker (HTTPS on the `WORKER_URL` host, `downloaded` mode only): `GET` one payload with
the artifact grant, and `POST` one startup-failure report with the wrapper launch credential. The
Worker forwards an admitted report to the Sandbox DO as `startup-failed`.

### Workspace artifact access

**Transfer grants.** The wrapper sends artifact bytes to
`/sandbox-transfer/:sandboxId/:allocationId/:wrapperInstanceId/artifacts/objects`. Each route
calls `authorizeTransfer(c, 'workspace_artifacts')`, which verifies the bearer grant, the path
identity and the scope. A grant is HS256 with `type: 'sandbox_transfer'`, audience
`cloud-agent-sandbox-transfer`, scopes `logs | workspace_artifacts`, and a four-hour lifetime.
Legacy `control_log_upload` grants are accepted only on log routes, never on artifact routes.
Authorization failures are `400` invalid identity, `401` unauthorized, and `403` identity or
scope mismatch.

The wrapper generates a fresh random `wrapperId` for each process. It sends that ID in `hello`
and uses it in the transfer URL, so the transfer identity and the control-socket identity match.
The launch environment also carries `SANDBOX_TRANSFER_URL` and `SANDBOX_TRANSFER_GRANT`; the
legacy `CONTROL_LOG_*` values stay for old wrappers.

A wrapper that advertises `transferGrants` in `hello` may send
`{ type: 'transfer.grant', requestId }` on the current control socket. The Sandbox DO answers
`transfer.grant.result` with `grant` and `expiresAt`, or with an error. It mints only for a
current bound socket and uses `sandboxId`, the durable `allocationId` and
`AllocationState.wrapperId`; the frame cannot choose the identity or scopes. Errors are
`not_ready` and `unavailable`, both retryable. The wrapper renews at half the lifetime and once
on `401`, only while connected. Without renewal it keeps using the launch grant for logs until
that grant expires.

**HTTP contract.**

| Route                                                                                                                | Success                                                                | Errors                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUT .../artifacts/objects?path=<p>` with `Content-Length` and `X-Content-SHA256` (content type comes from the path) | `200` `{ status: 'committed' \| 'unchanged', revision }`               | `400` path, hash or length, `401`/`403` authorization, `409` stale, `411` missing length, `413` file or quota, `415` content encoding, `422` hash mismatch, `429` too many uploads in flight, `503` storage or missing/expired reservation |
| `DELETE .../artifacts/objects?path=<p>&hash=<h>`                                                                     | `200` `{ status: 'deleted' \| 'absent' \| 'hash_mismatch', revision }` | `400` path or hash, `401`/`403` authorization, `409` stale, `503` not connected                                                                                                                                                            |

`PUT` validates the path and length, reserves a key, streams to R2, then commits. A rejected
commit leaves the object queued as an orphan. The Sandbox DO checks the current allocation and
wrapper at reserve and commit; a replaced wrapper gets `409 stale`.

**tRPC.** `listWorkspaceArtifacts`, `getWorkspaceArtifactDownloadUrl` and
`deleteWorkspaceArtifact` are `protectedProcedure` queries or mutations. They call
`requireCurrentSessionAccess`, resolve the session's `sandboxId` and read the Sandbox DO. They
never prepare, start or wake a sandbox. Access failures are `FORBIDDEN`, or
`SERVICE_UNAVAILABLE` when the access lookup fails. Missing session metadata or a missing
artifact is `NOT_FOUND`; a missing download configuration is `PRECONDITION_FAILED`.

- `listWorkspaceArtifacts` returns `{ revision, entries }`; entries carry `contentHash` and
  `updatedAt`.
- `getWorkspaceArtifactDownloadUrl` signs a presigned R2 GET for 300 s with an attachment
  disposition, using the read-only key scoped to the artifacts bucket. HTML, XML and SVG are
  forced to `application/octet-stream`.
- `deleteWorkspaceArtifact` passes `expectedHash` to `deleteWorkspaceArtifactForUser` and returns
  its status and revision.

### Startup mode rollout

- A deploy does not replace a running native container, so an existing allocation keeps its mode.
- CI publishes runtime payloads create-only by content hash, and the descriptor last. The deploy
  reads an immutable handoff for the exact commit, and verifies the base image digest and both
  payloads before it deploys a `downloaded` target.
- All targets use `downloaded` runtime-free, including organization and personal sessions.
  Preinstalled images and startup cohorts are not supported. Rollback selects a previously verified
  runtime release and compatible base image rather than switching startup modes.
- The runtime-free image change relies on B1 (#7914), which is already merged: a running container
  captures under the image that it started with, including after DO reconstruction.
- `runtime-targets.json` owns mode and image. Deployment renders Worker vars and the native image
  from it. Real-provider qualification evidence remains pending and is not implied by the broader
  configuration; see `runtime-rollout.md` for the checks and rollback procedure.

### Runtime credential proxy

Modern runtime authorization uses the existing Worker facade for model, backend and native
ingest/export requests on every supported provider. Each outbound request resolves the current
Session-owned token through its renewing authorization path. No modern backing token reaches the
wrapper, and no capability or direct-token fallback can redeem the registration snapshot.

Kilo execution requires modern runtime authorization, whether credential containment is enabled
or disabled. The wrapper receives only a session-bound runtime credential proxy handle. The
legacy Kilo broker capability and direct-token execution paths are retired. Git credential
containment and managed SCM direct-token paths keep their existing behavior.

Managed SCM request-body inspection pre-checks `Content-Length` (rejecting oversized bodies before
allocating, capping initial allocation at 64 KiB, growing only as bytes arrive, and rejecting
mismatched declared lengths on EOF), trims buffers to exact length, recomputes `Content-Length`
when forwarding buffered bodies, and applies each caller's byte limit and a 30-second total read
deadline. GitHub git replay is capped at 1 MiB; bootstrap JSON inspection is capped at 16,000
bytes; `kgh2` GraphQL JSON body forwarding is capped at 6 MiB. An unavailable replay body keeps the
single-forward path. The reader inspects a clone and preserves the original request body for
forwarding.

### Managed SCM containment inventory

The shared core in `src/scm-broker/` parses carriers, redeems capabilities, forwards requests,
and emits bounded diagnostics. `git-token-service` still owns authorization and credential selection.
`admission.ts` owns active grant selection, target admission, alias matching, renewal, and
post-await checks for every provider. SandboxControl supplies current allocation, owner, routes,
and scope grants. It serializes admission and persists renewed grants. It stores no second cache.
Vercel verifies BYOC ownership and OIDC identity outside that queue. Its adapter supplies a bound
identity and rechecks expiry inside admission. Cloudflare supplies trusted platform container
identity through its outbound handler. Logical sandbox IDs and forwarded headers are never authority.
The native wrapper keeps Kilo handling and credential-free or caller-owned credential forwarding. `forwardResolvedScmCapability` accepts a resolved capability, a token-service
binding, and trusted container identity. It cannot route an alias through a Sandbox DO.

The tables describe broker admission, not successful upstream operations. Upstream token permissions
remain decisive. No inspected validator enforces task-branch names or parses receive-pack bodies.

**Supported**

| Case                        | Current authority and transport                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub `kgh2`               | HTTPS on `api.github.com`, `github.com`, `uploads.github.com`, and `npm.pkg.github.com`; default port only. For `POST https://api.github.com/graphql`, the broker forwards JSON bodies up to 6 MiB (`MAX_GITHUB_LEGACY_GRAPHQL_BYTES`) to `git-token-service`; other routes keep streaming bodies.                                                                                     |
| GitHub operations           | REST/PR, GraphQL, identity, upload/npm, Git read/write, LFS, archive requests, and runner operations pass destination validation. Redirects still need separate admission.                                                                                                                                                                                                             |
| GitHub credential selection | Native installation and selected-user sources retain their current identity pins and renewal checks. User-source failure never falls back to installation authority. Installation tokens select repository names but do not narrow App permissions, including organization-level permissions. Selected-user tokens have no broker-side cross-repository path fence.                    |
| Legacy GitHub `kgh1`        | Legacy unbound capabilities no longer redeem; the credential broker accepts only container-bound `kgh2` values.                                                                                                                                                                                                                                                                        |
| GitLab `kgl2`               | Exact configured HTTPS origin and base path, including configured non-default ports. Project REST accepts the encoded project path; numeric selectors require the matching project-source capability. Matching REST subpaths have no method restriction.                                                                                                                               |
| GitLab Git/LFS              | Enumerated refs, upload/receive-pack, batch, locks, verify, and unlock paths. Modern validation does not constrain their methods or queries. Legacy unbound capabilities no longer redeem.                                                                                                                                                                                             |
| Bitbucket `kbb1`            | Exact Git/API origins and repository path boundaries. No method/body policy. Encoded slashes remain valid in query data, not paths. Credential-source and repository identity fences remain unchanged.                                                                                                                                                                                 |
| Carriers                    | Canonical Basic uses `x-access-token`, `oauth2`, or `x-token-auth` for its provider. API `Bearer`/`token` supports existing casing and whitespace; GitLab permits only `Bearer` or `PRIVATE-TOKEN`. Matching duplicate GitLab carriers redeem once.                                                                                                                                    |
| Header replacement          | Managed requests replace `Authorization` and use manual redirects. GitLab replaces both authorization surfaces. Mixed managed and caller-owned carriers fail closed before resolution or forwarding.                                                                                                                                                                                   |
| Native adapters             | SDK containment classes register `MANAGED_SCM_OUTBOUND_HANDLER` through the inherited setter. Other SDK classes keep HTTPS interception disabled. Native Containers passes trusted identity through unchanged props, after installing HTTPS `*` and all-HTTP interception before contained startup.                                                                                    |
| Optional egress restriction | Native Containers checks its trusted allowlist before credential handling. Unrestricted native requests without managed carriers retain their original headers and redirect policy. Containment does not require restricted general egress.                                                                                                                                            |
| Retry and bounds            | Only eligible GitHub upload-pack reads retry 429 responses: three retries, 30 seconds per scheduled wait, and 60 seconds of total scheduled waits. An excessive next wait returns the current response. POST replay includes exactly 1 MiB; over-cap or unavailable bodies forward once. This is not a total request deadline. Diagnostics read at most 2 KiB within 100 milliseconds. |

### AWS egress admission

The EC2 host redirects workload HTTP and TLS traffic to its proxy. The proxy requests policy with
proof tied to the current AWS instance and allocation. The Worker rechecks the owner connection
and durable allocation before returning policy or allowing managed SCM. The Worker route owns
credential redemption and request forwarding. See [AWS network access](aws-network-access.md).

**Intentionally denied**

| Case                  | Existing decision                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed credentials   | Unsupported versions/carriers, wrong Basic usernames, malformed aliases, and conflicting managed carriers fail closed. Capability expiry, container binding, source replacement, and revocation remain with their current owners.                                                                                                                       |
| GitHub destinations   | Non-HTTPS URLs, URL credentials/fragments, non-default ports, raw IPs, and hosts outside the four-host set cannot redeem `kgh2`. Legacy `kgh1` values fail closed with `invalid_capability`.                                                                                                                                                            |
| GitLab                | Identity, GraphQL, unrelated projects, origin/base-path escape, traversal, and non-enumerated web/Git paths cannot redeem managed credentials.                                                                                                                                                                                                          |
| Bitbucket             | Other repositories, origin changes, traversal, and encoded path slashes cannot redeem managed credentials.                                                                                                                                                                                                                                              |
| Retry exclusions      | Push/discovery for receive-pack, LFS, API requests, 403 responses, and responses without an observable reset never enter the GitHub retry loop.                                                                                                                                                                                                         |
| Current Vercel limits | Contained Vercel uses the same capability path as native providers. Live GitHub clone, fetch, push dry-run, and credential-denial checks passed. GitLab and Bitbucket parity checks remain synthetic. Explicit repository tokens are rejected, as on native providers. Restricted egress uses the shared [sandbox egress proxy](#sandbox-egress-proxy). |

**Changed**

Vercel forwarding uses the verified `https://oidc.vercel.com/<team-id>` issuer and
physical session ID. Creation persists the resolved team/project/runtime locator
before contacting the provider. Admission rejects absent or mismatched identity.
BYOC credential lookup and JWKS verification run outside the lifecycle queue. Current-allocation
admission, alias resolution, bounded capability renewal, and persistence remain one serial operation.
Already admitted requests may finish after retirement. Later requests must pass admission again.

Cloudflare retains direct encrypted capability compatibility with the current container-bound form.
Vercel accepts aliases only and always requires verified provider identity. Both use the same
carrier classifier and forwarding pipeline. Cloudflare resolves aliases once and forwards the
resolved capability without re-entering admission. Native restricted-egress rules still apply
before SCM handling, including their non-default-port restriction. Vercel reconstructs the exact
configured GitLab origin and port before shared target admission.

The prepared forwarder preserves caller-owned authorization on unmanaged requests. Managed requests
use only the admitted capability, without another alias lookup. Both paths remove forwarding metadata,
canonicalize Host, stream bodies, and return redirects without following them. Tests cover a
2,097,169-byte upload-pack request above the 1 MiB replay cap; it forwards once.

Contained SCM grants have one shape on every provider: a bound GitHub, GitLab, or Bitbucket
capability behind a control-plane alias. Vercel no longer has native-token rows, header-injection
rules for SCM, or legacy Kilo token injection; Kilo always uses the runtime-credential facade.
Issuance and renewal use the existing Cloudflare policy for every compute provider.
GitHub uses the stored user-authorization fallback setting. No compute provider overrides the
permission scope. Integration pins, configured denials, and source authorization remain unchanged.
With a verified contract, new managed Vercel scopes prepare bound
capabilities and compose forwarding through the normal create/update policy paths. Without it,
preparation fails specifically with `provider_identity_mismatch` and never falls back to credential
injection.
GitLab retains its integration, account identity, instance, and project metadata. Bitbucket retains
organization and repository UUIDs; encrypted capabilities pin integration and credential identity.
Vercel domain rules use the GitLab hostname; admission and redemption retain the configured HTTPS port.
Native restricted egress still denies non-default ports. Live Vercel interception on those ports remains unverified.
Mixed token/capability rows and wrong allocation bindings are invalid. Tokenless generic Git remains
available. Compute selection preserves BYOC ownership/readiness and review/remediation tool exclusions.
Without a verified contract, selection reports Vercel unavailable for non-Git repositories.
Selection availability does not establish that managed forwarding is ready.

The token service still supports optional `permissionScope: repository` for other callers.
That policy narrows installation App permissions with an explicit repository-permission allowlist.
It uses separate cache entries and fails closed when permissions are unavailable.
Cloud Agent uses the same existing default policy for every compute provider, including configured
GitHub selected-user fallback. It does not select the optional repository-permission override.
Upstream token permissions remain authoritative. Synthetic upstream tests do not prove live GitHub
permissions or remote operation success. The shared refactor has local test evidence only.
The registered route accepts both the exact configured locator and appended original paths. Only
validated forwarding metadata reconstructs the upstream path/query; the URL suffix cannot select
another locator or change the configured OIDC audience. This matches the official SDK's
[`normalizeForwardUrl` handling](https://github.com/vercel/sandbox/blob/main/packages/vercel-sandbox/src/proxy.ts),
but does not establish live provider path behavior.

Local Workers tests exercise both adapters through alias resolution and real token-service redemption,
with synthetic credential stores and upstream responses. They verify registered Vercel routes, GitLab project REST/Git/LFS,
Bitbucket Git/API, traversal and identity denials, manual redirects, and a 2,097,169-byte GitLab push.
GitLab cases cover configured HTTPS port 8443 and wrong-port denial without widening other SCM origins.
Native cases run with and without optional egress restrictions.
The lifecycle suite uses real DO storage and a synthetic identity contract. It covers reconstruction,
all-request admission, mixed scopes in both orders, sibling release, and failed policy publication.
These are handler/runtime proofs, not provider interception or successful remote Git transfers.

**Unverified**

SDK-double tests prove registration structure, not live interception. Live provider identity mapping,
forwarded paths/queries, ingress limits, SNI/Host mismatch, raw-IP and alternate-protocol bypass behavior,
and redirect chains require provider evidence. Complete archive/LFS transfers can use additional hosts;
admission of the first request does not prove end-to-end support. Actual production App permissions
and upstream endpoint success are not established by unit tests. This boundary protects managed
credentials; it does not deny all direct upstream access or constrain caller-owned credentials.

Policy sources: [token-service validators and redemption](../../git-token-service/src/index.ts),
[GitLab paths](../../git-token-service/src/gitlab-session-capability.ts),
[installation token generation](../../git-token-service/src/github-token-service.ts),
[native wrapper](../src/sandbox-outbound.ts),
[Vercel transforms](../src/sandbox-control/vercel-network-policy.ts),
[Vercel firewall](https://vercel.com/docs/sandbox/concepts/firewall#requests-proxying), and
[Cloudflare outbound handling](https://developers.cloudflare.com/containers/configuration/outbound-traffic/).
Vercel forwarding matchers do not deny unmatched traffic; a catch-all permits domain-less bypass.
Cloudflare outbound handlers cover HTTP(S), not arbitrary protocols or ports.

Before activation, use a disposable non-persistent development sandbox and an operator-owned HTTPS
capture endpoint. The account needs Sandbox create, exec, network-policy update, and stop access
for one selected Vercel team/project. Production access is not required. Capture only sanitized
`iss`, `aud`, `team_id`, `project_id`, `sandbox_id`, optional `sandbox_name`, physical REST IDs,
and original path/query. Never retain the JWT or authorization headers. Compare a GET probe and
a POST with 2,097,169 synthetic bytes against the provider session ID; stop the sandbox afterward.
Verify path/query propagation, request byte count, forwarding duration, and replacement rejection.
Do not infer immutable identity from the physical name.

Use the existing `VercelSandboxRestClient` with a development account token supplied only through
the environment. Create a runtime-source sandbox with `timeoutMs: 120000` (the client sends
`persistent: false`) and this policy, replacing the capture origin with the operator's endpoint:

```json
{
  "allow": {
    "github.com": [{ "forwardURL": "https://capture.example/scm/vercel/ses-probe01" }],
    "api.github.com": [{ "forwardURL": "https://capture.example/scm/vercel/ses-probe01" }],
    "*": []
  }
}
```

Execute these synthetic requests inside that allocation. The capture endpoint must drain bodies,
return a fixed response, verify signatures, and retain only the sanitized fields listed above.
Never proxy these probe requests upstream or log incoming headers. Compare observed `aud` against
the configured URL, not the appended path. Repeat after replacement with the same physical name.

```sh
curl --max-time 30 'https://github.com/acme/probe.git/info/refs?service=git-upload-pack'
curl --max-time 30 'https://api.github.com/repos/acme/probe/issues?state=open'
head -c 2097169 /dev/zero | curl --max-time 90 --data-binary @- 'https://github.com/acme/probe.git/git-receive-pack?probe=1'
```

Stop the exact returned session in a `finally` block. Record failures and elapsed times without
tokens. The development probe and GitHub session checks passed on 2026-11-02.
See [local verification evidence](../scripts/setup-local-vercel.md). No deployment was performed.

Cloudflare's public Worker ingress limit depends on the account plan: 100 MB, 200 MB, or up to
5 GB. An edge 413 can occur before this handler runs. Streaming cannot remove that restriction.
Workers HTTP duration has no fixed limit while connected, but Vercel forwarding duration remains
unverified beyond the tested 8 MiB transfers and Git operations. Before production rollout,
confirm ingress and duration compatibility and resolve any confirmed reduction. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

The container outbound handler has a separate cap: Cloudflare limits one outbound HTTP request body
to 100 MiB (104,857,600 bytes) by default, and streaming or chunked encoding does not raise it. A
larger `git push` is rejected at that hop with HTTP 413 before the SCM provider receives it. For a
managed receive-pack POST, the broker logs `Managed SCM push body rejected at the container outbound
limit` with `bodyLimitBytes`, `declaredBodyBytes` and, for an unknown-length body,
`forwardedBodyBytes`, then answers 413 with a body that names the limit. The byte evidence infers
that cap; it does not prove the platform rejected the request when the account limit is higher. Git
discards a response body of 300 or above, so `git push` prints only `RPC failed; HTTP 413`. Push in
smaller commit batches, or raise the account limit with Cloudflare Support. The Worker never rejects
a body at this cap itself, and Git LFS uploads keep their own 413.

### Sandbox egress proxy

An egress allowlist and an egress audit are product logic in one shared core,
`proxySandboxEgress` (`src/egress/sandbox-egress.ts`). A provider supplies two primitives in the
capability table (`packages/worker-utils/src/sandbox-provider-capabilities.ts`):

| Feature              | Meaning                                                                   | Containers | Vercel | Cloudflare (retired) |
| -------------------- | ------------------------------------------------------------------------- | ---------- | ------ | -------------------- |
| `egressProxy`        | Sandbox egress reaches the Worker proxy with a verified sandbox identity. | yes        | yes    | no                   |
| `egressProxySeesAll` | The proxy sees all HTTP(S) egress, not only the listed hosts.             | yes        | no     | no                   |

One rule, `egressRequestSupported`, reads them: an allowlist needs `egressProxy`; an audit without
an allowlist needs `egressProxySeesAll`; a session without an egress request is always supported.
Registration, the sandbox selection and metadata schemas, the Sandbox DO pin checks, the
saved-allocation skip and the web guidance use this rule. The pin checks and the schemas also
require an isolated sandbox. The audit read requires `egressProxy`.

**Core.** For each request: a strict URL check against the allowlist (`https` or `http`, the
default port, no userinfo, an exact host); then one audit row when the policy has audit; then a 403
`Egress destination disallowed`, or a fetch with `Host` from the URL and `redirect: 'manual'`.
A failed audit write gives 502 `Egress audit unavailable` and sends nothing. Containers runs the
core from its outbound handler. The audit store is one `EgressAuditStore` for each logical sandbox,
reached only through `egressAuditStore` (`SANDBOX_CONTAINERS` by the logical sandbox id). Its use
is provider-neutral: for a Vercel sandbox the object starts no container, sets no alarm and writes
no billing record. Retention is the same on both providers: at most 256 chunks of 64 rows. When
the store is full, a write deletes the oldest chunk if its last write is at least 60 seconds old;
otherwise the write fails, and the request gets 502. Rows have no time-based expiry.

**Vercel request path.** A restricted Vercel policy (`restrictVercelEgress`) has the effective
allowlist as its keys and never `'*'`. The Worker host keeps its credential rules and a Host-pin
transform; every other listed host keeps its credential rules and ends with a forward to
`/scm/vercel/<sandboxId>`. An unlisted name does not resolve in the sandbox. A policy that cannot
be built creates no sandbox and sends no update. The route then:

1. reads the target from the `vercel-forwarded-*` headers;
2. admits the request: the pin policy, then the live allocation (owner, allocation id, provider
   ref, not stopping or stopped), then the Vercel OIDC token (issuer, audience, team, project,
   sandbox name, `exp`). An unavailable allocation gives 403 `allocation_unavailable` before the
   token check. A bad or expired token, or a token of another sandbox, gives 401;
3. strips every `vercel-*`, `x-vercel-*` and `x-forwarded-*` header, the token and hop-by-hop
   headers. It keeps `upgrade` only on a WebSocket upgrade;
4. runs the core with the pin allowlist minus the Worker host, so the Worker host, another port,
   userinfo, `http` and an IP literal give 403. The core writes a `denied` row only when the pin
   has audit;
5. sends an unmanaged request with `fetch`, and a managed SCM credential through the SCM admission.

A Vercel sandbox without an allowlist keeps the SCM forward path unchanged. The route never
proxies to a host outside the allowlist or the managed SCM targets.

The runtime proxy facade middleware leaves `/scm/vercel/` paths alone, so a forwarded request with
a runtime proxy handle in `Authorization` also reaches the route.

**Admission caches.** The Sandbox DO caches a verified identity for each token hash and allocation
(at most 64 entries, until the token `exp`); the live allocation check runs on every request. Each
Worker isolate caches an admitted result by sandbox id and token hash: at most 256 entries, for at
most 30 seconds and never past the token `exp`. A denial is not cached. So an isolate can admit a
request for up to 30 seconds after the allocation stops or changes. In that window the request
still passes the URL check against the admitted allowlist, and its audit row is still written.

**Differences on Vercel.**

| #   | Case                                                  | Containers                 | Vercel                                        |
| --- | ----------------------------------------------------- | -------------------------- | --------------------------------------------- |
| D1  | `http://` to a listed host                            | allowed                    | fails (connection reset); use `https://`      |
| D3  | unlisted host                                         | 403, audited `denied`      | does not resolve; not audited                 |
| D13 | audit                                                 | any network mode           | allowlist mode only                           |
| D15 | Worker host; a request that a credential rule matches | through the proxy, audited | direct, not audited                           |
| D16 | upload size                                           | no edge limit              | the request body limit of the Cloudflare plan |
| D17 | HTTP/2-only client, gRPC                              | not checked                | fails on forwarded hosts                      |

**Failure.** Egress stays restricted in each case: a refused update leaves the old policy in
force, and that policy has no `'*'`.

| Path                                                                           | Result of a policy that cannot be built or applied                                                                                     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Create                                                                         | No sandbox. The routes fail with `network_policy_failed`.                                                                              |
| Release (`applyVercelNetworkPolicyOrStop`), workspace Stop (`cancelWorkspace`) | The sandbox stops: `network_policy_failed` on a restricted sandbox, `sandbox_lost` on an unrestricted one (`refusedPolicyStopReason`). |
| Route grant at prepare (2 attempts)                                            | That route fails with `workspace_setup_failed`, stage `credential_policy_unavailable`. The sandbox keeps running.                      |
| A preparing route when the wrapper connects (`onWrapperConnected`)             | That route fails with `workspace_setup_failed`. The sandbox keeps running.                                                             |
| `bindRuntimeCredentialProxyHandle`, `updateNetworkPolicy`                      | The call fails. The sandbox keeps running.                                                                                             |

**Rollback.**

- No migration and no new Durable Object class.
- Deploy the Worker before the web app: the web guidance reads the same capability table.
- Revert of the Vercel `egressProxy = true` commit fails closed. Registration refuses a restricted
  Vercel request, and a live restricted pin makes `readProviderPin` throw. The stored metadata and
  registration of a restricted Vercel session fail validation, so the Session DO loads that session
  as absent until the commit is deployed again. Audit rows stay in the store, but the audit read
  refuses them. Nothing is deleted.
- After that revert, a live restricted Vercel sandbox runs until the Vercel sandbox timeout.
  `readProviderPin` runs in `initializeStorage`, so the Sandbox DO fails to initialize and cannot
  stop the BYOC sandbox in the customer account. Egress stays closed: the Vercel policy stays in
  force, and each forward gets 503 `forwarding_unavailable` because the admission cannot load the
  pin. To prevent this, stop live restricted Vercel sandboxes before the rollback.
- Revert the two `network_policy_failed` commits together (the reason, and the workspace Stop that
  uses it), and only when no stored route row holds that reason: the failure reason schema is
  strict, and a stored row with an unknown reason fails to parse.

### Compatibility and rollout

Persisted sessions and credential grants without modern runtime authorization remain readable
for viewing, Stop, deletion, and cleanup. Their next start, restore, resume, or warm message
delivery fails with `credential_upgrade_required` and asks the user to start a new session.
Messages and callbacks receive the same failure guidance. There is no production data migration
or automatic termination of an existing sandbox.

New session producers must issue modern control tokens. Web and workflow issuance requires
both `SHARED_RESOURCE_TOKENS_ENABLED=true` and `CLOUD_AGENT_RESOURCE_TOKENS_ENABLED=true`.
Worker-local producers use their existing modern issuance settings. Local development must
also enable modern issuance and configure a reachable Worker runtime proxy endpoint; enabling
containment alone does not enable legacy Kilo execution.

Handles are per worktree scope, including in a shared checkout: one handle serves every member of
the scope. A handle is bound to the user, organization, authorization, worktree scope, current
allocation/provider instance and wrapper identity; the attestation `resourceId` is the member that
served it. A socket reconnect on the same wrapper keeps the handle valid; allocation or wrapper
replacement and authorization revocation invalidate it. Renewal checks current principal and
organization membership bindings and never extends the delegation lifetime.

A contained handle can also be bound to the sandbox egress that sends it. The platform adds
`x-kilo-runtime-proxy-origin`, an HMAC of the sandbox egress ID, outside the sandbox. The
Containers outbound handler sets it on facade API requests and Session Sync `/v1/` requests,
and replaces any value from the sandbox. On Vercel, each runtime-proxy injection rule injects
it with the handle, including Session Sync. Session Sync forwards the proof through its
authorization binding to the same Sandbox DO check. The Sandbox
DO denies a handle without its own proof, so a copied handle fails from another host or through
another sandbox. The check applies only to providers whose platform egress adds the proof.
AWS BYOC retains its existing authorization checks until its egress adds the proof.
`RUNTIME_PROXY_ORIGIN_ENFORCE_IDS` lists the sandbox owner's user ID or the paying organization ID
(the Containers billing payer or the Vercel BYOC organization). `*` covers every owner on
Cloudflare Containers and Vercel. Empty or unset enforces nothing. The Sandbox DO reads
the list on each request, so removing an ID stops enforcement at once, also for running
allocations. Allocations that started before this check are exempt until they stop. A local
HTTP development facade (`http://host.docker.internal:<port>`) is also exempt: local workerd
intercepts container egress only on ports 80 and 443, so local facade requests never get a proof.
HTTPS local facades still require a proof. The facade removes the header before the upstream call.
Deploy Session Sync proof forwarding before the Cloud Agent origin gate. Requests without a
proof omit the new binding field, so older Cloud Agent bindings still accept their request shape.

Because the handle is scope-wide, revoking one member's handle no longer stops another member's
in-flight model calls while a surviving member can still serve; that member's **new** sends are still
denied. The usage `session_id` attribute on a forwarded request is the wrapper's forwarded
`X-KILOCODE-TASKID`; it is not verified in this repository that Kilo sets it per chat.

A modern worktree scope adopts one canonical handle shared by all of its member roots. When less than
the 1-hour proactive threshold remains on that canonical, `deliver` re-mints through an active member
whose live delegation outlives it (a joining prepare instead mints through itself and reads no
delegation), adopts the new handle for every member row, and fans the new `session.credentials` out to
every ready or preparing member; a superseded handle stays accepted and keeps its provider rules until
its own `exp`. While the current canonical
is still valid the route continues on it. Once it has verifiably expired the route fails
(`workspace_setup_failed`), whether no member's delegation is still live or a live member's handoff
mint failed: the verified-expiry check immediately before send is the gate. A ready member that missed a fanout is
reconciled with the current canonical immediately before its next prompt, and a preparing member on
`session.ready`, before it is published ready. An already-ended canonical is recovered through any
member that is still live. A fresh Git/Kilo grant re-issue still sends its frame even when the handle
string is unchanged, because Git material is independent of the proxy handle.

A turn or PTY that crosses handle expiry still receives a 401 from the facade; that is existing
behavior. Kilo's reaction to a 401 and its descendant-abort semantics are not verified in this
repository.

### Runtime compatibility and rolling deployment

No admission pause or fleet shutdown is required. Existing allocations keep their runtime keys,
HOME paths, per-session handles, and repository-only mixed credential compatibility.
They can finish active work, accept new work, admit sibling sessions, and renew credentials.

The Sandbox DO stores one runtime contract per allocation in `allocation_runtime_contract`:

- A missing record means an existing allocation and preserves legacy behavior.
- A new allocation starts `pending`. Its first authenticated wrapper selects `legacy` or `worktree`.
- The wrapper advertises `x-kilo-worktree-runtime: 1` on the WebSocket upgrade.
  Old Workers ignore this header; their strict `hello` schema remains unchanged.
- The contract stays fixed across reconnects, wrapper replacement, and DO restarts.
  A shared allocation rejects a wrapper without the capability before replacing its working socket.
- Normal allocation replacement clears the contract and permits fresh negotiation.

Registration retains `runtimeIsolation` for compatibility. The Sandbox removes it only from frames
for a negotiated shared allocation. Updated wrappers still honor it for legacy allocations.
This preserves old runtime and HOME identities. A `worktree` runtime HOME is
`/home/<sha256(directory)>`, shared with the environment builder.

Deploy in this order:

1. Deploy `services/session-ingest` from the first stack PR. Wait for deployment success.
2. Deploy `services/cloud-agent-next` and its wrapper image from the complete stack, including these
   compatibility fixes. Keep API, web, and automated callers running.
3. Check an existing allocation: send a follow-up and add a sibling session.
   Check a fresh allocation: prepare a profile/permission session and two chats in one worktree.
   The fresh compatible allocation must share a runtime and handle; the existing allocation must keep its layout.

Use the `Deploy Cloudflare Workers` workflow (`deploy-workers.yml`) with the selected release ref.
Set `worker` to the service path above and `target_environment` to the target environment.
Its automatic changed-worker matrix runs services concurrently, so deploy the ingest prerequisite
separately before releasing the remaining stack.

The corrected intermediate wrapper PR preserves per-session behavior and can run with the old Worker.
Only the complete stack advertises worktree sharing. An old image starting during deployment remains
compatible and uses legacy behavior for that allocation's lifetime.

For `SandboxContainers` (`scheduling_policy: "durable_object"`), the new named image map affects future
starts. It does not replace running containers. Existing allocations migrate through their normal
lifecycle. See [Cloudflare scheduling policies](https://developers.cloudflare.com/containers/configuration/scheduling-policy/#configure-named-images).
Other providers retain their existing deployment and allocation lifecycle behavior.

After sharing activates, retain this contract negotiation in any Worker rollback build.
A pre-compatibility Worker cannot safely serve allocations already using shared handles.
Do not downgrade such allocations to an old wrapper image. Roll forward with a corrected compatible
build instead; no fleet shutdown is part of this rollout.

The stored admission containment selection determines the proxy grant's `direct` or `contained`
mode. The environment default is captured at registration when admission omitted a selection;
callers cannot choose proxy mode independently. Runtime authorization does not require SCM
containment: Cloudflare Sandbox and Cloudflare Containers support both modes, while Vercel still
requires containment. Unsupported modes and invalid modern facade configuration are rejected
before queuing work. Contained SCM resolution and Vercel policy remain enforced.
Every `session.attach` carries the route's workspace configuration. The wrapper's preparation
manager owns the decision: while another route holds the runtime key, the attachment uses the
retained configuration and the offered one is ignored. When no route holds the key, the offered
configuration establishes the workspace configuration, or restores it when the workspace is
rehydrated. Every later sibling attachment reuses that configuration and does not reconfigure it
per chat. The last route's release drops the runtime's in-memory copy. The Sandbox DO keeps no
per-socket record of sent configuration, so hibernation does not change the result. Independent
workspace runtime keys remain isolated.
The runtime still rejects profile MCP drift on legacy preparation paths.

#### Workspace Cloud Agent authority

The built-in `kilo-cloud-agent` MCP server, child launches, child management and child callbacks
use the workspace's own authority, not the authorization of any chat. One
`CloudAgentWorkspace` Durable Object per workspace (`CLOUD_AGENT_WORKSPACE`, named
`ownerId:workspace_<uuid>`) owns that authority. The canonical workspace ID is `workspace_<uuid>`,
where `worktree_<uuid>` is the worktree; a session without a worktree is its own workspace. The ID
names the workspace for its whole life, including after the chat with the same UUID is deleted.
Credentials keep the `CloudAgentAuthority` v1 claim: `parentSessionId` is the canonical workspace ID
and `authorizationId` is the workspace's current authorization.

The workspace record binds the canonical workspace ID, worktree, owner and organization. It stores
the workspace's runtime delegation (at most 24 hours), revocation state, origin and network policy.
The creating chat supplies these values once, if it has policy-bearing runtime authorization and
does not use a legacy shared sandbox. Origin and child depth do not limit new registrations.
Legacy tokens without runtime authorization do not provide MCP.

New workspace records also retain the creating chat's resolved profile and environment for child
launches. An explicit environment selection overrides this default. Inheritance applies only when
the launch repository belongs to the inherited environment, if one is present. The Worker rechecks
repository access before registration.

Adoption copies the stored authorization, including expired or revoked state, and imports the
creating chat's legacy child registry. A sibling chat cannot supply this data. Deleting the creating
chat first completes adoption so the authority and registry survive. Deleting a standalone session
or starting worktree deletion ends the workspace authority with a tombstone adoption cannot overwrite.

Every issuance, launch, management call and delegation checks the stored record and then renews it,
which rechecks the owner, organization membership, credential pepper and admitting device session in
the database. A failed binding persists `revoked`. A transient database failure is unavailable, not
revoked. The record must be unchanged after the check.

The MCP credential expires with the workspace delegation. An expired authority is restored only when
the owner sends a message with a user credential in any chat of the workspace: that send mints a new
workspace delegation with live owner, organization and device-session checks, and the workspace
accepts it only if its current authorization is the expired one it reported. A revoked or deleted
workspace, a sibling chat's authorization, a Cloud Agent or delegated token, an automation
admission, a sandbox restart and a stale credential never restore authority. MCP is optional, so a
failed renewal never fails the send. Before a prompt, the Sandbox DO offers a newer workspace MCP
credential when the one it last sent is missing or due, so a renewed authority reaches a running
runtime without a restart; a preparation after a restart receives it in `session.prepare`. Built-in
credential refresh is not profile MCP drift and does not reconfigure the workspace's MCP set.

The MCP transport does not identify the invoking chat. A completion callback either opens a new
chat in the launching workspace (`workspace:new-chat`) or notifies one existing chat in it
(`workspace:<session-id>`). The new-chat form derives its operation and session identity from the
persisted callback message ID and delegates the workspace authority to the new chat, so it needs an
active authority. The session form needs a workspace that is not deleted or revoked; an expired
authority can still notify an existing chat, which runs on that chat's own authorization. The target
must be an accessible chat of the same worktree, owner and organization. A standalone parent
can use `workspace:<session-id>` to receive the callback in its own chat. A deleted target fails
the callback; it is never redirected to another chat. The
invoking chat learns its own session id from the `cloud-agent-context` line in its turns.

The scoped connection uses dedicated tools, not API `search` or `call`. It can discover repositories,
branches, environments and models; launch children; attach files; read child history, message results
and artifacts; answer or reject questions; send or cancel queued messages; and stop a child. It can
file child workspaces, sync or restack child branches, and create chats in a direct child's workspace.
Stacking is permitted on the caller's own workspace or a direct child. Management revalidates the workspace
authority and the target's persisted spawn lineage (`parentCloudAgentSessionId` equals the canonical
workspace ID), owner and organization; the workspace itself, its chats and unrelated sessions are not
valid management targets, so a child cannot be managed from another workspace or organization. Each
child can launch and manage its own children. Follow-ups require a
stable message ID and cannot change callbacks, runtime configuration or delegation lifetime.
Interrupt stops work; it does not delete the child workspace. Launch idempotency stays in the
operation ledger by `operationKey`.

The workspace durably indexes newly created children for bounded, cursor-paginated listing.
Registry entries are discovery hints: every returned child is reauthorized, and database or DO
outages fail the query rather than reporting an empty list. An empty page can still have a
`nextCursor` when its entries no longer authorize. Children created before the original index was
introduced are not backfilled; explicit management by ID still checks their lineage.
`getMessageResult` returns the message status, structured failure with stage and code, final
assistant message ID and text, gate result, and last seen branch when available. It also returns
a preparation summary for the requested message with attempt status, failed step label and safe
reason, without commands or output. Only the final message settled by an outcome captures an
assistant answer. Prefer completion callbacks for notification when a batch drains and for recent
activity, which polling does not return. Use bounded polling to check a specific message's result.

Rollout: existing workspaces adopt their creating chat's authorization on first use, with the same
authorization ID, so MCP credentials issued before the rollout stay valid until their own expiry.
Existing child records keep their lineage, because their `parentCloudAgentSessionId` already is the
canonical workspace ID. Queued callbacks keep their payload and resolve the workspace through the
child's lineage. A workspace whose creating chat was deleted before rollout has no adoption source
and stays without MCP. Deploy the Worker with the `v16` migration; no other service changes.

Sandbox DO ↔ wrapper (WebSocket frames): `hello`, `welcome`, `shutdown`, `heartbeat`, `heartbeat_ack`,
`session.prepare`, `session.progress`, `session.ready`, `session.failed`, `workspace.capture` and
`workspace.captured` (legacy wrappers only; always answered `ok: false`), `session.credentials`, `session.prompt`, `session.abort`, `session.answer`, `session.release`, `session.events`,
`session.outcome`, `events_dropped`, terminal control requests, worktree-change requests,
worktree-deletion requests (`worktree.prepareDeletion`, `worktree.delete`; both answer with
`worktree.result`), and `preview.tunnel` (Sandbox DO to wrapper: open a new preview tunnel; no
reply, see [Preview tunnel](#preview-tunnel-wrapper-tunnel)). Terminal bytes use the existing
wrapper-to-Session-DO terminal socket.
`worktree.git` is the one new worktree frame: the Session DO forwards one Sync or Restack request
and the wrapper answers with the same `worktree.result` envelope. Its request payload and result
are the shared `worktreeBranchOperation*` schemas; the result discriminates
`changed`/`unchanged`/`conflict`/`refused`. A successful request has a 450-second reply bound
(120s fetch + 120s rebase + 120s push plus overhead), not the 30-second capture bound.
The wrapper advertises `worktreeGit: true` in its hello. A running older wrapper remains
usable for turns and Changes but receives no git-operation frame; Sync and Restack fail
immediately with `wrapper_upgrade_required` until that sandbox restarts on the updated runtime.

### Stacked workspaces

A stacked workspace records a base branch and the exact parent tip it was created from, plus the
parent worktree. The flat `prepareSession` input and the grouped `start` input accept `baseBranch`,
`baseSha` and `parentWorktreeId`; they are validated at the boundary and stored as grouped
`SessionMetadata` v2 (`repository.baseBranch`, `repository.baseSha`, `workspace.parentWorktreeId`).
The first session-ingest ownership row for the worktree records the same three values and later
sibling registrations leave them untouched. A sibling chat inherits them; a transcript fork does
not (a clone create never passes them).

The Sandbox DO forwards the stored `baseBranch` and `baseSha` in `session.prepare`. For a V2
environment workspace, registration also puts them only on the launch repository's entry in
`roots`; the wrapper uses each root's fields rather than copying the route-level base to every
repository. This applies even to a single-repository V2 environment. A route without `roots` uses
the route-level base for its single checkout.

When the wrapper creates the working branch and no local or remote branch exists, it fetches
`origin/<baseBranch>` and checks `baseSha` is an ancestor of it before running
`git checkout --no-track -b <branch> <baseSha>`. It never tracks the parent branch, so auto-commit
pushes only the workspace's own branch. The appended system instruction names
`--base <baseBranch>` and forbids pushing any other branch. A missing base branch fails
non-retryable (`base_branch_missing`); a base that moved between resolution and fetch fails
`base_branch_changed` (retryable); a rebuilt workspace whose recorded base is no longer an ancestor
fails `base_branch_stale` (non-retryable, because a retry cannot re-resolve it). Restoring a
workspace that has a pushed branch ignores `baseSha` and checks out the pushed branch.

Changes compares against `repository.baseBranch` (the default branch when absent), not
`repository.upstreamBranch`, so a session with only an upstream branch is no longer diffed against
itself. When the requested base ref no longer exists the wrapper falls back to the default branch
and reports `comparison.baseRefFallback`; the request itself is unchanged, so old live wrappers
still accept the strict `worktree.summary` payload.

`syncWorktreeBranch` and `restackWorktreeBranch` are session-addressed Worker mutations:
`{ cloudAgentSessionId, baseBranch?, upstreamSha? }`. The target
worktree, branch, directory and sandbox are derived from the session, and only a browser workspace
session with its own sandbox is eligible. An idle sandbox is woken through the ordinary
`session.prepare` path with no synthetic turn; preparation is bounded at 90 seconds and returns a
bounded failure. The wrapper owns the active-turn, dirty-tree and directory locks and answers
`refused`; the DO never forces a rewrite over a running turn. Neither the Worker nor the Session DO
retries an ambiguous transport timeout: the operation may have force-pushed, so the caller gets
`operation_outcome_unknown` and must inspect the branch rather than retry blind.

A completed (`changed` or `unchanged`) result persists its effective `baseBranch`/`baseSha` into the
Session DO's grouped metadata and registration route. Sync preserves the recorded fork boundary
when a merge-base against a retargeted base would regress it; this prevents replaying an old
parent's commits after a squash merge. A result whose fields are null retains the recorded base.
If Restack first needs to reconcile the remote, it returns a Sync result and does not claim or
persist the requested Restack base. The caller must restack that layer before advancing the stack.
The web router writes effective values to Postgres only after a completed operation. It then
propagates them to other root chats in the worktree through the idempotent `adoptWorktreeBase`
mutation, which checks `expectedWorktreeId` and never wakes a sandbox. Sibling adoption failures
are logged without hiding the completed operation. `conflict`/`refused`/timeout never change the base.

### Startup mode rollout

- An image change requires capture to key a snapshot with the image that the allocation started
  with. Capture uses that recorded image, including after a Worker deploy. A legacy running
  allocation with no recorded image skips capture until the next allocation.

### Preview

Preview reaches a dev server in a live interactive (`workspace_*`) sandbox through a dedicated
per-port hostname. It handles ordinary HTTP and WebSocket upgrades.

- **Hostname dispatch.** Before any route match, the Worker tests the request hostname against its
  `PREVIEW_HOST_SUFFIX`: a hostname of exactly `<label>.<suffix>` is a preview request, and every
  other hostname falls through to the normal routes. The label is `p<port>-<workspace-uuid-hex>`
  (port 1024-65535; at most 63 characters). The Worker derives the session and port from the label
  alone and never selects a session from a path prefix, query or header.
- **Availability.** `PREVIEW_HOST_SUFFIX` turns preview on. The web app reads availability through
  the Worker's `getPreviewOptions({ cloudAgentSessionId })` query, which answers the session's
  preview hostname with a `{port}` placeholder (`p{port}-<hex>.<suffix>`) or `enabled: false`. The
  web app has no preview configuration and no copy of the label format; it adds the browser-facing
  Worker scheme and port, as the open hop does. One gate (preview enabled, the viewer can open a
  terminal, a `workspace_*` session) controls both the preview button and preview links in the
  chat: an assistant link to a loopback address with a port in range (`localhost`, `127.0.0.1`,
  `0.0.0.0`, `[::1]`, `[::]`) shows the real preview URL with its path, and a click mints a ticket
  for that port and path. A copied preview URL opened without the cookie gets the 401 below.
- **Live service discovery.** The web app can ask `listPreviewServices({ cloudAgentSessionId })` for
  the services listening inside the session's live sandbox. The Worker runs the current-session
  access check, the Session DO owns eligibility and the sandbox lookup, and the Sandbox DO returns
  `{ services: Array<{ port, name, description? }>, status: 'running' | 'not_running' | 'not_ready'
  | 'unsupported' }`. `running` with an empty list is a real scan result; a stopped sandbox is
  `not_running` and a preparing or disconnected one is `not_ready`. Discovery never starts, resumes
  or wakes an allocation: it reads route/allocation state off the operation queue and asks only an
  already-bound wrapper. A scanner or transport failure is an error, not an empty list. The wrapper
  derives each port from `/proc/net/tcp` and `/proc/net/tcp6` listening sockets, attributes the
  socket inode through `/proc/<pid>/fd`, and offers only sockets owned by a sandbox process. Unowned
  listeners (proxy, sidecar, provider control) and Kilo serve/control plus provider-reserved ports
  are skipped; the manual port field remains the fallback when ownership is inaccessible. Results
  are deduped and sorted across 1024-65535 and bounded. Names come only from an allowlist of
  framework/executable labels plus an optional safe directory basename, with `HTTP server` for an
  attributed process outside that allowlist; raw argv, environment values, secrets and full paths
  never cross the socket. The web app calls this on demand and does not poll it automatically.
- **Entry exchange.** The web app mints a 60-second HS256 entry ticket (audience
  `cloud-agent-preview`, purpose `preview`, claims `userId`, `cloudAgentSessionId`, optional
  `organizationId`, `port`) and opens `<worker>/preview/open?ticket=<jwt>[&path=<path>]` on the
  Worker host. That hop verifies the ticket, derives the label from its claims, and answers **303**
  to `<label>.<suffix>/.kilo-preview/enter?ticket=<jwt>[&path=<path>]` on the same scheme and port;
  it does not run the access check or consume the ticket. A `GET`/`HEAD` on the enter path with
  a valid ticket runs the access check once, then consumes the ticket `nonce` through
  `StreamTicketNonceDO` (single use, as for stream and terminal tickets), sets a host-bound 1-hour
  session token (audience
  `cloud-agent-preview-session`, type `preview_session`) as a cookie, and answers **303** to the
  requested path with the ticket removed. The path is client input, so the enter step owns its
  check (`src/preview/return-path.ts`): only a same-host path that starts with one `/`, has no
  backslash or control character, is at most 2048 characters and is not under `/.kilo-preview` is
  kept; any other value lands on `/`. Cookie names are scheme-owned: `__Host-kilo_preview` over https,
  `kilo_preview` over http (local dev); both are HttpOnly, `SameSite=Lax`, `Path=/`, no `Domain`,
  `Secure` only over https. The entry ticket never reaches the document URL. Any method other than
  `GET`/`HEAD` answers 405.
- **Per-request access check.** Every proxied request (asset, form POST, WebSocket upgrade) validates
  the session token (signature, audience, type, exp, derived label) and re-runs
  `requireCurrentSessionAccess`. There is no in-isolate cache, so revocation takes effect on the next
  request, subject to any Hyperdrive query caching of the access query. A database outage fails the
  request instead of hiding revocation. Both tokens share one claims check; the label derived from
  the claims must equal the request label, which also proves the port and the `workspace_` session.
- **Off-queue transport and the physical boundary.** The Worker resolves coordinates with an
  off-queue path: Session DO `resolvePreviewTarget()` (eligibility and `sandboxId` only) → Sandbox DO
  `previewTarget` (the only owner of route and allocation state for preview; one storage pass, no
  enqueue, no wrapper traffic). The Worker then calls `fetch()` on the physical Durable Object
  that owns the port; the request carries the reserved `x-kilo-preview-*` markers so the physical DO
  selects the preview port path rather than the control path. The markers are a dispatch selector,
  not authentication: the trust boundary is the private DO binding plus ingress stripping, and the
  DO never falls through to the SDK `fetch()` (which can start a container) for a marked request.
  The path exists because a WebSocket `Response` cannot cross an RPC boundary back to the Worker,
  while a `fetch()` response can. The Worker strips client-supplied `x-kilo-preview-*` headers once,
  at the top of its default `fetch`, so no route can forward one into a sandbox DO.
  The `transport` in the coordinates selects the upstream (`src/preview/upstreams.ts`):
  `durable-object` for `cloudflare-containers`, and `wrapper-tunnel` for every other provider that
  supports preview (Vercel and AWS EC2).
  See [Preview tunnel](#preview-tunnel-wrapper-tunnel).
- **No start, no wake.** Preview never starts, resumes or wakes an allocation. A request for a
  session whose sandbox is stopped or asleep fails without creating a generation; the user starts
  the session again.
- **Activity.** Preview does not update SandboxControl's activity anchor or request an explicit
  activity lease. SandboxControl's existing idle deadline still stops the allocation, even with
  preview/HMR traffic. Normal active-agent heartbeats still renew leases.
- **Reserved ports.** The physical DO refuses the provider's own control port with 403 before it
  opens the container port: 3000 for `cloudflare`; `cloudflare-containers` reserves none. The
  physical DO owns this check because it is the one check a leaked marker cannot bypass. On the
  tunnel, the wrapper refuses the provider's port (`vercel` 23456) and the port of each of its own
  `kilo serve` processes on loopback, so the answer is the same 403. Only 1024-65535 are eligible.
  The table (`src/shared/reserved-ports.ts`) also feeds the Cloud Agent rules file, which tells the agent not
  to start servers on the reserved port, to use the port that its server prints, and to report the
  exact `http://localhost:<port>` URL. Legacy writers and the V2 wrapper (through
  `CONTROL_SANDBOX_PROVIDER` in its launch env) write the same `~/.kilocode/rules/cloud-agent.md`.
- **Origin and WebSocket.** A WebSocket upgrade, and any non-GET/HEAD request, is admitted only when
  `Origin` equals the preview origin; a foreign, `null` or missing `Origin` is 403 before the
  resolver or fetch. Ordinary GET/HEAD requests do not use `Origin` for admission. Upstream requests
  always carry `Host: localhost:<port>`. Every upstream request also forces `Origin:
  http://localhost:<port>`, not only when the browser sent the preview origin; this is a recorded
  deviation from the original plan (which rewrote only a matching origin) and is safer, because a
  sibling preview's origin is never forwarded to the app.

**Status map.** Every body is fixed text; the ticket and upstream error text are never returned.
Request and response bodies stream; there is no body-size cap.

| Condition                                                                                                                                                                           | Status                 | Body                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------ |
| `/preview/open` or enter method other than `GET`/`HEAD`; proxied `TRACE`/`CONNECT`                                                                                                  | 405                    | `Method not allowed`                                                           |
| `/preview/open` while `PREVIEW_HOST_SUFFIX` is unset                                                                                                                                | 404                    | `Preview is not configured`                                                    |
| Invalid or missing entry ticket on `/preview/open` or the enter path (signature, audience, purpose, claims, `exp`, `nonce`), or a label derived from it that does not name the host | 401                    | `Preview ticket is missing or invalid`                                         |
| Entry ticket whose `nonce` was already consumed                                                                                                                                     | 401                    | `Preview ticket was already used. Open the preview again from the chat.`       |
| Ticket nonce store (`StreamTicketNonceDO`) throws on entry                                                                                                                          | 503 + `Retry-After: 1` | `Preview is temporarily unavailable`                                           |
| Missing, invalid, expired or wrong-audience/type session token, or a derived label that does not name the host                                                                      | 401                    | `Preview session is missing or expired. Open the preview again from the chat.` |
| Proxied `/.kilo-preview/*` path                                                                                                                                                     | 404                    | `Not found`                                                                    |
| WebSocket upgrade or non-`GET`/`HEAD` with a foreign, `null` or missing `Origin`                                                                                                    | 403                    | `Cross-origin preview request rejected`                                        |
| Access denied                                                                                                                                                                       | 403                    | `Session access denied`                                                        |
| Reserved port (`cloudflare` 3000), refused by the physical DO; on the tunnel, the provider port or a `kilo serve` port, refused by the wrapper                                      | 403                    | `That port is reserved`                                                        |
| Access database unavailable                                                                                                                                                         | 503                    | `Session access is temporarily unavailable`                                    |
| Ineligible platform                                                                                                                                                                 | 409                    | `Preview is only available for interactive Cloud Agent sessions`               |
| Unsupported provider                                                                                                                                                                | 409                    | `Preview is not available for this sandbox provider`                           |
| Route preparing, or no session metadata yet                                                                                                                                         | 503 + `Retry-After: 1` | `The sandbox is not ready`                                                     |
| Resolver RPC failure (after a native DO retry of a marked read) or physical DO `fetch()` throw                                                                                      | 503 + `Retry-After: 1` | `Preview is temporarily unavailable`                                           |
| Sandbox route failed or absent for this session, allocation stopped/stopping, no current `providerRef`, or the physical DO not running                                              | 503                    | `The sandbox is not running`                                                   |
| Request headers over the cap (40 forwarded, name > 128, value > 8192; bounds header work before the access query and DO calls)                                                      | 431                    | `Preview request headers are too large`                                        |
| Connection refused on the container port                                                                                                                                            | 502                    | `Nothing is listening on that port`                                            |
| No upstream response headers within 60 s (a dev server can compile a page on first request)                                                                                         | 504                    | `The server on that port did not respond in time`                              |

- **Accepted residuals.** The SDK physical DO name is the stable pinned sandbox id, so a
  resolve-to-fetch race can reach a replacement container of the same owner scope / same session
  sandbox (SandboxContainers is fenced by `allocationRef` + state; SandboxControl rejects other
  owners, and the per-request access check still applies). Kilo's `serve` listener binds loopback
  on 4096 or a random port, so a preview can reach it; the wrapper starts every `kilo serve` with
  its own random `KILO_SERVER_PASSWORD` and sends Basic auth on each of its own connections, so a
  preview request to that port gets 401 from Kilo. The physical boundary is still the
  sandbox/workspace, not the individual chat. An entry ticket
  is single use and expires after 60 seconds, so a stolen ticket yields a session only if the thief
  uses it before its owner does. Service workers are not blocked, so an app on a stable
  `(session, port)` origin can register one. Established WebSockets are not re-authorised after
  upgrade: revocation applies to new requests and upgrades only. Cookie jars are not guaranteed
  independent: the preview zone must be a separate registrable site from every trusted app origin,
  but apps can still set parent-domain cookies, and `*.localhost` is not a faithful site-isolation
  model. The entry ticket is not bound to the browser that asked for it. Any user can mint a ticket
  for their own session and send the `/preview/open` link to another user, whose browser then runs
  the sender's app on a sibling host of the zone. Until the zone is on the Public Suffix List, that
  app can set `Domain=<zone>` cookies: they make the other user's preview requests fail with 431,
  or they put cookies into that user's dev apps. The enablement checklist makes the list entry a
  prerequisite. The entry ticket is carried in the `/preview/open` and enter URLs, so platform
  observability or Logpush may capture it; single use and the 60-second TTL bound replay.
  The `@cloudflare/containers` `Container` constructor calls `renewActivityTimeout()` when an evicted
  DO wakes, so a preview request that wakes an evicted DO can extend the SDK sleep timer; our code
  paths never call it.
- **Enablement checklist.** Put the preview zone on a separate registrable site from every trusted
  app origin. Add the zone to the Public Suffix List, and set `PREVIEW_HOST_SUFFIX` in production
  only after the main browsers ship that entry. With the suffix set any user can mint a ticket and
  send the link. A pilot before the entry ships needs a server-side gate on ticket mint and entry,
  which does not exist.
  With the entry, each `<label>.<zone>` is its own site: a sibling host cannot set zone-wide
  cookies, and `SameSite` treats it as cross-site. (We did not choose a browser-bound ticket, such
  as a POST open hop with an `Origin` allow-list: the browser sends `Origin: null` after a
  cross-origin redirect, so the web app would have to post to the preview host directly.) Add DNS
  `*.<zone>`; add the Worker route `*.<zone>/*`; issue a certificate covering the wildcard label;
  set the Worker `PREVIEW_HOST_SUFFIX` to `<zone>`; redeploy the Worker. The web app needs no
  change: it shows the preview button once the Worker reports preview as enabled. The `kilo serve`
  password is in the wrapper, so ship a sandbox image with it before you enable preview; an older
  image leaves `kilo serve` open to a preview of its port. An AWS EC2 stack pins a host AMI. The workload starts the downloaded runtime on that host.

#### Preview tunnel (`wrapper-tunnel`)

A provider without a private network path to its sandbox (today Vercel and AWS EC2)
reaches the dev server through the wrapper. `resolvePreviewTarget` gives such a provider
`wrapper-tunnel` coordinates with the allocation id as `allocationRef`. The allocation id fences
the preview cookie: a cookie for a replaced allocation gets 401. All the checks above (host,
cookie, access, `Origin`, header caps) run first, and the route's response sanitizer runs on every
tunnel response, as on the Containers path.

- **Path.** Browser → Worker preview route → `PreviewTunnel` DO named `<sandboxId>:<allocationId>`
  → one binary WebSocket that the wrapper opened → wrapper → `127.0.0.1:<port>`. The wrapper
  connects to `/sandbox-preview-tunnel/<sandboxId>` on the host of its control URL
  (`previewTunnelUrl`). Hostname dispatch runs first, so a preview-host request to that path goes
  to the preview route, never to tunnel admission.
- **Admission.** The tunnel route checks the launch JWT first, as for the control socket. Then it
  calls the mandatory Sandbox DO `admitPreviewTunnel` RPC, which runs
  `validateAllocationCredential`: a stale allocation, a wrong credential, or a `stopping` or
  `stopped` allocation is refused with 403. Only then does the Worker send a new upgrade request,
  with the connect header and no client header, to the `PreviewTunnel` DO.
- **Demand.** The tunnel opens on demand. When a request finds no tunnel, the DO calls Sandbox DO
  `requestPreviewTunnel(allocationId)` once; requests that arrive during the wait share it. The
  Sandbox DO sends `preview.tunnel` to the bound wrapper (`requested`), or answers `not_ready` (no
  bound wrapper, or another allocation) or `outdated` (the wrapper did not advertise
  `previewTunnel`). A request waits at most 10 s for the connect. Each `preview.tunnel` frame makes
  the wrapper close its current tunnel and open a new one. A new connect replaces the old tunnel
  with close 4001 and fails its open streams.
- **Lifecycle.** The wrapper pings every 30 s and closes the tunnel after 2 missed pongs. It closes
  the tunnel 5 minutes after its last stream ends, and it never reconnects by itself: the next
  browser request asks again. The DO keeps no storage. An open HTTP stream keeps the DO in memory.
  The tunnel socket and the browser WebSockets use the hibernation API, so a tunnel with only HMR
  sockets can hibernate; a browser WebSocket survives a wake through its socket tags.
- **No activity.** The demand RPC and the tunnel touch no queue, alarm, lease or activity anchor,
  and the wrapper does not count tunnel streams in its heartbeat. An open tunnel never keeps a
  sandbox running; the idle deadline still stops it.
- **Protocol.** A frame is `[type u8][stream u32 big-endian][payload]`
  (`src/shared/preview-tunnel-protocol.ts`). Types: 1 `open`, 2 `head`, 3 `data`, 4 `end`,
  5 `reset`, 6 `credit`, 7 `ws_open`, 8 `ws_accept`, 9 `ws_text`, 10 `ws_binary`, 11 `ws_close`.
  JSON payloads are strict schemas. The DO allocates every stream id: HTTP ids are below
  `0x80000000`, WebSocket ids are at or above it. The wrapper acknowledges each `open` and
  `ws_open` at once with a zero-byte `credit`, before its loopback connect; a `reset` (for example
  `busy`) is also an acknowledgement. When an open has no acknowledgement in 3 s and the tunnel
  sent no frame since that open, the tunnel is dead: the DO closes it with 4002, asks for a new
  tunnel and tries once more. A tunnel that sent other frames is alive but slow, so the stream goes
  on and its head or accept backstop bounds the wait; a burst of opens on a busy sandbox does not
  drop the tunnel. HTTP bodies move within credit in both directions. WebSocket
  messages move without credit, as on the Containers path.
- **Untrusted wrapper.** The DO closes the tunnel on a text message (1003), an unknown type, a
  frame for a stream it did not open, data over the credit, credit over the window, a second head
  or an oversize frame (1008; a WebSocket message over 1 MiB is 1009). The only call out of the DO
  is the demand, which carries no tunnel data, so no tunnel byte reaches a control path. A late
  frame for a stream that ended recently is ignored.

| Bound                                                                      | Value                                |
| -------------------------------------------------------------------------- | ------------------------------------ |
| JSON payload (`open`, `head`, `ws_open`, `ws_accept`, `reset`, `ws_close`) | 64 KiB                               |
| `data` payload                                                             | 64 KiB                               |
| WebSocket message (`ws_text`, `ws_binary`)                                 | 1 MiB                                |
| Credit window, each stream and direction                                   | 256 KiB                              |
| Open streams, each tunnel                                                  | 128 HTTP + 128 WebSocket             |
| Requests that wait for a free stream                                       | 512, each for at most 10 s, then 503 |
| Acknowledgement from a silent tunnel / connect wait                        | 3 s, one retry / 10 s                |
| Time to response head                                                      | wrapper 60 s; DO backstop 65 s       |
| Time to an open loopback WebSocket                                         | wrapper 10 s; DO backstop 15 s       |
| Ping / missed pongs / idle close (wrapper)                                 | 30 s / 2 / 5 min with no stream      |

- **Memory.** The DO holds response data only within the credit it granted: at most 256 KiB for
  each HTTP stream, so at most 32 MiB for 128 streams. Fixed receive storage coalesces DATA frames;
  one-byte frames cannot retain one array per byte. Completed unread responses keep their slots
  through tunnel replacement and late resets until the browser drains or cancels them.
  This is a receive-storage bound, not a total isolate-memory bound. It reads a request body only within the
  wrapper's credit, and a waiting request holds no body bytes. On each side a body pump also holds
  one source read while it waits for credit. WebSocket messages have no credit: each message is at
  most 1 MiB, and the runtime send buffers hold the rest, so the WebSocket relay has no total
  bound. A body that breaks after the head resets the stream, and the browser sees a broken body.
- **Wrapper body memory (open limit).** The wrapper has no bound for request or response bodies.
  Bun's `fetch` reads the loopback response ahead of the DO's credit, and Bun's `node:http` client
  does the same. `fetch` also pulls a streamed request body before the dev server reads it, so the
  wrapper gives the request credit back early. Measured locally on Bun 1.3.14 with a dev server
  that writes only when its socket drains: a browser that read 1 MiB/s got 4 MiB in 4 s, the dev
  server wrote all 64 MiB in that time, and the wrapper RSS rose from 75 MiB to 280 MiB. One fast
  64 MiB download raised it to 340 MiB. A `fetch` upload to a server that never reads pulled all
  16 MiB in 2 s. So one large or endless body and a slow reader can fill the wrapper's memory
  reservation. A paused `node:net` socket stops at the kernel buffers (about 2 MiB), so the
  follow-up is a loopback HTTP/1.1 client on `node:net` that also writes the request body only
  when its socket drains.

| Failure on the tunnel                                                                                                | Status                 | Body                                                                          |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------- |
| No bound wrapper, or the allocation changed                                                                          | 503 + `Retry-After: 1` | `The sandbox is not ready`                                                    |
| The wrapper did not advertise `previewTunnel` (older runtime)                                                        | 409                    | `Preview needs a newer sandbox runtime. It works after the sandbox restarts.` |
| No connect within 10 s, a silent tunnel again after the retry, or the tunnel closed during the request               | 503 + `Retry-After: 1` | `Preview is temporarily unavailable`                                          |
| All streams busy after the 10 s wait, a full wait queue, or the wrapper's own cap                                    | 503 + `Retry-After: 1` | `Too many open preview requests`                                              |
| Reserved port, refused by the wrapper                                                                                | 403                    | `That port is reserved`                                                       |
| Nothing listens on the loopback port                                                                                 | 502                    | `Nothing is listening on that port`                                           |
| No response head in time                                                                                             | 504                    | `The server on that port did not respond in time`                             |
| A head that preview cannot pass on: a status outside 200-599, a header the Worker cannot send, or a head over 64 KiB | 502                    | `The server on that port sent a response that preview cannot pass on`         |
| An open frame over 64 KiB                                                                                            | 431                    | `Preview request headers are too large`                                       |
| A request that the codec cannot carry                                                                                | 400                    | `Preview cannot pass on this request`                                         |

- **Cost.** Each browser request or WebSocket upgrade is one DO request; each tunnel connect and
  each demand is one more. Cloudflare bills incoming WebSocket messages to the DO (tunnel frames,
  browser messages) at 20 messages to one request; outgoing messages and incoming protocol pings are
  free. The DO is billed for duration while an HTTP stream is open; a hibernated tunnel is not.
- **Window limit.** One HTTP stream moves at most one window (256 KiB) for each round trip between
  the wrapper and the DO. The DO is created near the first request that reaches it, which is the
  browser's Worker location, not the sandbox. At a 90 ms round trip one stream moves about
  2.8 MB/s (inferred, not measured); parallel streams add up. The follow-up is a location hint that
  places the DO near the sandbox region. The integration run measures the real number.
- **Release.** The wrapper advertises one optional `previewTunnel: true` hello field
  (`z.literal(true)`). The Worker accepts it and the wrapper sends it in the same release, as for
  `startCommands` and `worktreeGit`; the hello schema stays strict. A running older wrapper gets
  409 until its sandbox restarts on the new runtime. The release adds the `PreviewTunnel` Durable
  Object class with migration `v17` (`new_sqlite_classes`). Cloudflare blocks `wrangler rollback`
  to a version before a Durable Object class change, so a Worker rollback across `v17` is not
  possible: fix forward.

### Public mapping

New states map onto the current public contracts; no public shape changes.

| New state                           | `/stream` (`src/shared/protocol.ts`)                                                                                                                                                                                                                                                                                                              | Report `run.status`          | Callback `status` |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ----------------- |
| Message `queued`                    | `cloud.message.queued`                                                                                                                                                                                                                                                                                                                            | `queued`                     | —                 |
| Message `accepted`                  | `cloud.message.sent`                                                                                                                                                                                                                                                                                                                              | `accepted`                   | —                 |
| Message `completed`                 | `cloud.message.completed`                                                                                                                                                                                                                                                                                                                         | `completed`                  | `completed`       |
| Message `failed`                    | `cloud.message.failed`, `status: 'failed'`, reason; `error` is the reason's text from `failure-messages.ts` (Kilo text passes through)                                                                                                                                                                                                            | `failed` with stage and code | `failed`          |
| Message `cancelled`                 | `cloud.message.failed`, `status: 'interrupted'`, reason `interrupted`                                                                                                                                                                                                                                                                             | `interrupted`                | `interrupted`     |
| Route `preparing(step)`             | `preparing` v2 row (`attemptId` = route attempt, `triggerMessageId` = oldest queued message; the step's detail is its `latestDetail`) and `cloud.status` `preparing`. A stepless view for the same attempt keeps the current step                                                                                                                 | —                            | —                 |
| Route `ready`                       | `cloud.status` `ready`                                                                                                                                                                                                                                                                                                                            | —                            | —                 |
| Route `failed`                      | `cloud.status` `error`                                                                                                                                                                                                                                                                                                                            | —                            | —                 |
| Finalization running                | `cloud.status` `finalizing`, from a wrapper `finalizing` event; `ready` again on the outcome                                                                                                                                                                                                                                                      | —                            | —                 |
| Stale Kilo `busy` after a turn ends | When Kilo's last root status is `busy` or `retry`, an accepted message settled after it, and none is accepted now, `connected` carries `sessionStatus: idle`, so a reload after a hang or kill does not apply that stale status. Otherwise `connected` omits it and Kilo's replayed status applies, including native work without a Cloud message | —                            | —                 |

Reports carry `failureStage` and `failureCode` from the closed pairs in
`packages/worker-utils/src/cloud-agent-queue-report.ts`. `classifyControlPlaneFailure`
(`src/telemetry/control-plane-failure.ts`) stays the one owner of this mapping; its cases change to
the new reasons. The `session_message_committed` diagnostic keeps its name and fields so the
failure monitors keep working.

The session list remains a PostgreSQL read (`cli_sessions_v2`), including for Kilo v2,
whose transcript lives in the Session DO rather than the old ingestion pipeline.
The Session DO projects its existing message, native status, pending interaction,
and route state into `busy`, `retry`, `question`, `permission`, `idle`, or `failed`.
It publishes changes through the `SESSION_INGEST.publishCloudAgentSessionStatus`
service binding. While work continues to produce events, busy/retry summaries
also refresh at most once per minute so the sidebar's 20-minute stale-status
cutoff does not hide a long-running background chat. Same-status refreshes update
SQL recency without emitting another status notification; idle sessions do not refresh.
There is no refresh-only alarm: a silent runtime must not gain synthetic liveness
from the sidebar projection. Execution supervision and its failure deadlines are unchanged.
Ingest checks the user and immutable Cloud Agent session owner
under the row lock, applies the existing `status_transition_id` ordering, and
broadcasts `session.status.updated` through the existing UserConnectionDO. A browser
still uses one user-level WebSocket for the whole sidebar, not one per session.

Kilo v2 has no session-ingest client, so the same publication also carries what that
client writes for Kilo v1. `lastActivityAt` is the receipt time of the latest event
that wrote the transcript (`TRANSCRIPT_EVENT_TYPES` in `list-status.ts`); ingest
moves `cli_sessions_v2.last_activity_at` forward only, which keeps a working chat in
the active-session list and dates its row. It rides status changes and refreshes,
each at most once a minute: busy and retry refresh on any event, and any other
status refreshes when transcript activity is newer than the last snapshot, so a
wait on input while subagents keep working still proves the session live.
`rename` is a native rename of the root: a root `conversation.source` whose source
names the root too (one naming another session is never stored), whose session title
differs from the stored source and is not a creation placeholder. A rename forces a
snapshot and stays in newer snapshots
until one is delivered, naming the snapshot that first carried it. Ingest applies it
like a CLI rename report (it replaces a generated title), with a `session.updated`
notification, in the status transaction and only while the stored
`status_transition_id` is older than that first snapshot: a late publication cannot
replace a newer rename, and a repeat of a delivered rename cannot replace a later user
rename. Kilo v1 never sends `conversation.source`: its CLI keeps reporting its own
titles.

`liveSummary` and `totalCostMicrodollars` are the session card summary and cost total
of a Kilo v2 root, the `cli_sessions_v2.live_summary` and `total_cost_microdollars`
that the session-ingest client writes for Kilo v1. Lists, the session card and the
briefing read them from the row; only an open chat reads the cost from the Session DO.
`native-live-summary.ts` folds each stored root `conversation.message.updated` into a
summary kept in DO storage, in the transaction that stores the event: the last started
tool names the step through the shared step table (`shell` runs like `bash`), an
unfinished reasoning item at the end of the content is `thinking`, the last `todowrite`
is the plan, the latest assistant message's error is the failure (`aborted` is
`cancelled`, `provider.*` is `provider`, `tool.*` is `tool`, anything else `other`),
and a new root user message starts a turn with an empty summary. Kilo v2 reports no
session diff, so `changes` stays null. The root's idle `session.status` clears the step
and plan in the transaction that stores it, as the Kilo v1 idle transition does, so a
turn that opens without a root user message (a background command's completion) does
not start with the last turn's step; an idle or failed snapshot shows no step or plan.
That turn's busy `session.status` clears the failure in the transaction that stores it,
as the Kilo v1 busy transition does, so the working snapshot does not show the previous
turn's failure while the session works; the failure otherwise stays until such a busy
status or a new root user message starts a turn. The cost is the root's assistant-only cost
total (`cost-total.ts`), the same value an open chat shows. Both ride every snapshot of
a root with a native transcript and are absent for Kilo v1, whose ingest client keeps
writing them. The first summary forces a snapshot; a changed one refreshes at most once
per 10 seconds, the Kilo v1 summary write window, and status changes carry the final
value of a turn. Ingest writes the summary in the status transaction only when the
publication's status is not stale and the summary changed, so a late publication cannot
replace a newer summary; a change under an unchanged status refreshes a session card
that follows the session, as the Kilo v1 summary write does. It moves the cost forward
only, together with the activity in one statement that writes no row version unless one
of them advances.

Publication has one durable, coalescing latest-status obligation per Session DO.
Its monotonic ULID cursor survives eviction and clock rollback. Each RPC has a
5-second deadline and failed publication retries on the shared alarm after 30
seconds, even when execution has ended. It never delays admission, answers, or
terminal outcomes. Duplicate or older updates cannot overwrite newer SQL state;
deleted sessions are never recreated. Notifications remain best effort, with the
existing list reconciliation and reconnect fetch repairing missed notifications.
Deploy session-ingest before cloud-agent-next; no database migration is needed.

The session list also records the session's Kilo runtime in `cli_sessions_v2.version`
(`CLI_SESSION_VERSION_BY_RUNTIME_HARNESS`: `1` Kilo v1, `2` Kilo v2, `0` unknown).
After a delivery to a `ready` route, the Session DO sends that route container's
`runtimeHarness`, which the connected wrapper reported, through
`SESSION_INGEST.recordCloudAgentSessionHarness`. Ingest writes only the row that
matches the user and Cloud Agent session, and keeps `updated_at`. Ingest returns
`true` for a matching row, including an idempotent repeat, or `false` for no match.
The Session DO persists one pending record before publication. Publication runs
in the background with a five-second timeout and never waits for another delivery.
Failures and unmatched rows retry through the shared alarm every 30 seconds, even
after completion or eviction. After ten attempts, the alarm discards the pending
record and logs the retry limit; a later delivery can start another attempt batch,
including during the final retry window. Invalid record identities are logged and
skipped without failing an already accepted turn.
Acknowledged records survive eviction and suppress repeated writes for the same
runtime. Rows created before this record stay `0` until a new delivery records it.

| Reason                                                                                                                                                                                 | Stage / code                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preparation_timeout`                                                                                                                                                                  | `pre_dispatch` / `wrapper_start_failed`                                                                                                               |
| `workspace_setup_failed` with the failed step's subtype                                                                                                                                | `pre_dispatch` / `workspace_setup_failed`                                                                                                             |
| `repository_access_failed` (a repository of a multi-repository environment cannot be issued a credential; the route diagnostic stage `member_credential_failed:<repository>` names it) | `pre_dispatch` / `workspace_setup_failed`                                                                                                             |
| `billing_blocked` (actual compute credit denial)                                                                                                                                       | `pre_dispatch` / `payment_required`                                                                                                                   |
| `billing_unavailable` (existing Vercel admission failure)                                                                                                                              | `pre_dispatch` / `admission_billing_unavailable`                                                                                                      |
| `invalid_configuration` (proven provider configuration failure)                                                                                                                        | `pre_dispatch` / `sandbox_connect_failed`                                                                                                             |
| `sandbox_create_failed` (create attempt budget spent)                                                                                                                                  | `pre_dispatch` / `sandbox_connect_failed`                                                                                                             |
| `sandbox_unreachable` (queued transport recovery found no answer from the Sandbox DO within its window)                                                                                | `pre_dispatch` / `sandbox_connect_failed`                                                                                                             |
| `agent_unavailable`                                                                                                                                                                    | queued: `pre_dispatch` / `kilo_server_failed`; accepted: `post_dispatch_no_activity` / `wrapper_disconnected`                                         |
| `connection_lost`, `sandbox_lost`, `agent_restarted`, `agent_unresponsive`, `sandbox_out_of_memory`                                                                                    | `post_dispatch_no_activity` / `wrapper_disconnected`                                                                                                  |
| `no_progress`, `no_outcome`, `completion_unconfirmed`, `completion_quiet_drain`                                                                                                        | `post_dispatch_no_activity` / `wrapper_no_output`                                                                                                     |
| `prompt_failed`                                                                                                                                                                        | `post_dispatch_no_activity` / `wrapper_error_before_activity`                                                                                         |
| `sandbox_stopped` (idle while waiting on the user), `execution_limit`, `preparation_cancelled`                                                                                         | `interruption` / `system_interrupt`                                                                                                                   |
| Kilo final error, or `no_progress` during a Kilo model retry                                                                                                                           | `agent_activity` / `assistant_error`; responsibility from the existing assistant-failure helpers, so Kilo and provider errors stay attributed to them |
| Stop                                                                                                                                                                                   | `interruption` / `user_interrupt`                                                                                                                     |
| `runtime_artifact_unauthorized`, `runtime_artifact_invalid`, `runtime_cli_probe_failed`, `runtime_supervisor_missing`                                                                  | `pre_dispatch` / `wrapper_start_failed`                                                                                                               |
| `missing_metadata`, `invalid_model`, payment required                                                                                                                                  | Unchanged                                                                                                                                             |

## 11. Acceptance scenarios

Each scenario runs on the real local stack (Worker, both DOs, sandbox container, supervisor,
wrapper, Kilo, fake LLM) and checks durable message states, stream events, report and callback
counts.

1. **Cold first message.** Preparation steps are visible; the message completes; one callback.
2. **Warm follow-up.** No preparation rows; the message completes.
3. **Follow-up during an ordinary prompt turn.** B goes to Kilo promptly; A and B complete together
   from one outcome; one callback. This does not require bypassing a pending command/summary response.
4. **Kilo final error with A and B accepted.** Both fail with Kilo's reason; the next message
   works.
5. **Two chats in one worktree, two worktrees in one workspace, one workspace per sandbox.** Turns
   stream at the same time; Stop in one chat does not affect the others. Deleting the chat that
   issued the scope handle leaves surviving chats usable: their in-flight model calls keep working
   through a surviving member, whose attestation `resourceId` is that member, while the deleted
   root's ingestion/export and title writes are denied. Revoking the deleted member's handle does
   not stop a surviving chat's in-flight model calls while another member can serve, but a revoked
   member's new sends are denied. The usage `session_id` stays the forwarded `X-KILOCODE-TASKID`;
   this repository does not verify that Kilo sets it per chat. Last-member release retires the
   scope.
6. **Slash commands and attachment.** `/compact` summarizes the session; another known command runs
   as a command; an attachment reaches the model.
   A follow-up may wait for the command/summary response, then reaches Kilo in arrival order;
   immediate intake during those operations is not a completion gate. Credential refresh with
   native idle inspection and attachments held in either release order must not retire a pending
   or sibling submission client.
7. **Contained credentials.** Clone and Kilo calls work through contained outbound credential
   lookup, not only with direct credentials. Compatible legacy siblings can both publish/export
   native history through the installed shared alias. Busy renewal and a new preparation attempt
   leave that alias usable with fresh backing material. Policy failure never publishes rejected
   credentials; physical replacement rejects old aliases and preserves attempt deadlines. Eligible
   managed GitHub HTTPS clone and fetch carry the control alias on the first request and reject
   every redirect, while the credential flow stays contained resolution, repository-authorized
   redemption, and the bounded Retry-After handler.
8. **Stop during a turn.** Messages `cancelled` at once; Kilo aborted; the sandbox and the other
   routes keep running; the next message works on the warm route.
9. **Setup command fails.** Queued message fails with a visible reason; after fixing the setup the
   next message prepares again. Exhausted prepare/deliver RPC retries schedule bounded recovery
   passes without another send: after 15 s, then 30 s, then 60 s between passes. The first unanswered
   pass at least 90 s after the window opened fails queued work as `sandbox_unreachable` without
   replaying accepted work. While work stays queued and no recovery pass is due, a passive status
   check after 60 s recovers lost route notifications. A hung RPC releases admission and Stop within
   their transport bounds; late completions cannot revive cancelled messages. If attempt B starts
   but its prepare response is lost, B progress/ready is adopted from passive authority and stale A
   ready/failed cannot settle B's work. A reset during a recovery pass preserves its window and the
   original backstop deadlines. Stop, cancellation and deletion clear queued recovery without
   dispatch or duplicate reports/callbacks.
10. **Socket drop, wrapper returns within 90 seconds.** The turn completes; no message fails.
11. **Socket down for 90 seconds.** The sandbox stops; accepted messages fail (`connection_lost`);
    the next message creates a new sandbox in the same chat with restored history.
12. **Kilo killed after the turn made progress.** The wrapper restarts Kilo; accepted messages fail
    (`agent_restarted`); the next message works without a new sandbox.
13. **Wrapper killed.** The supervisor restarts it; old Kilo processes are gone; accepted messages
    fail (`agent_restarted`); the next message works in the same container.
14. **Container killed.** Not a separate detector. The wrapper connection closes, or the heartbeat
    deadline (45 s) closes it. That is scenario 11: after the reconnect window, accepted messages
    fail (`connection_lost`) and the next message creates a new sandbox. `sandbox_lost` is not this
    reason: it is a confirmed provider stop during worktree deletion, or a Vercel network-policy
    failure on session release. The plane does not poll the provider for a dead container.
15. **Idle stop with a pending question.** After 10 idle minutes the sandbox stops and the turn
    fails (`sandbox_stopped`); the answer or a new message continues the chat on a new sandbox.
16. **No progress.** Every native execution, including autonomous work without a Cloud turn,
    is interrupted after 20 minutes without real progress (`no_progress`). A silent running
    tool gets the same bound. User waits pause no-progress time; the separate 12-hour
    wall-clock cap (`execution_limit`) remains in force. A stall while Kilo retries the model
    request fails as the retried assistant failure, for example `rate_limited`, so a provider
    condition is not counted as a platform failure. After confirmed interruption, an
    otherwise idle sandbox stops after its normal 10-minute grace; active siblings retain it.
17. **Auto-commit fails.** The turn completes with a visible warning.
18. **Question answered live.** A question during a turn is answered; the same turn continues and
    completes.
19. **Kilo hangs during a model call.** The wrapper restarts Kilo within about 1 minute.
    Before any real progress, it may submit the message again once; a second hang fails it
    (`agent_restarted`). After observed assistant output, the progressed turn fails
    `agent_restarted` and a fresh message recovers the same chat. The real `first-token`
    fixture exercises this latter path: it emits a native text delta before the freeze.
    The failed original message remains present once in Kilo history.
    Held retired submissions rejected before or after the recovery callback cannot emit
    `prompt_failed` or block redispatch. A prompt first received during restart keeps that one
    recovery allowance; genuine application errors and real-progress work are not replayed as
    recoverable transport failures. Stop/release/new-turn fencing remains effective.
20. **Wrapper socket admission.** Missing/malformed, forged and wrong-sandbox credentials never
    resolve a Sandbox DO stub. Correctly signed retired allocations receive shutdown; terminal
    Worker-local rejection and stale-allocation rejection exit the wrapper cleanly, while ordinary
    network failure still reconnects. Silent, malformed-frame and non-hello candidates close at their
    original deadline after reconstruction, even while stopped, without changing allocation/route
    state or initializing provider work. Two concurrent candidates and overflow leave a healthy
    bound socket unchanged until an authorized reconnect completes; late closes retain their fence.
21. **Notification backpressure.** Flood events while a Session peer stalls: retained entries and
    UTF-8 bytes stay within 1,000 / 8 MiB, queued age uses the original two-second deadline and at most
    four lanes run. Healthy siblings can receive ready/outcome independently; retained per-session
    events and route transitions stay ordered before outcomes. More than four sessions are selected
    round-robin, but four occupied slow lanes may cause bounded fifth-session loss. Critical-only
    overflow drops newest, loss diagnostics stay bounded/internal and expired queue heads make no RPC.
    Heartbeats, alarms, stop and reconnect continue while notifications are held. Release retires
    references; reconstruction replays no notification backlog. Public events, reports, callbacks
    and the queued and accepted lost-notification backstops are unchanged.
22. **Permanent versus transient creation failure.** Balance lost after send preflight fails queued
    work promptly with `billing_blocked`, not preparation timeout. Proven local invalid configuration
    fails promptly with `invalid_configuration`. The safe stream reason, durable route/message,
    report stage/code and one report/callback per terminal batch stay consistent; no raw provider
    detail is forwarded. Native admission and active budget failures retain safe payer, balance and
    minimum details through durable message state, stream and replay. Active budget failure stops
    through the Sandbox DO without the reconnect delay. Stale allocation stop requests are ignored.
    An unreadable budget is reported as unavailable, without an add-credits claim.
    Native meter/database outages retry for one minute, including a hanging RPC,
    then fail as `billing_unavailable`. Reconstruction keeps the admission deadline. A healthy admission
    before the deadline succeeds. Stopping and later nonbilling startup retries receive a fresh
    admission budget. Other transient failures keep the ten-second pause, immutable attempt and original deadline. Owned refs
    use the existing stop ladder and retain unconfirmed physical evidence. Late results after hello
    cannot fail a healthy sibling or clean up its allocation. After restoration, a new message in
    the same session succeeds without changing the earlier terminal message or duplicating effects.
23. **Preview over the preview host (local fixture).** With Worker `PREVIEW_HOST_SUFFIX=localhost`,
    fetch the Worker with `Host: <label>.localhost` and a web-minted entry URL: the 303 sets an
    HttpOnly `kilo_preview` cookie and its `Location: /` carries no ticket; a follow-up GET loads the
    fixture; a form POST with the preview `Origin` echoes the body and never sees `kilo_preview`; a
    foreign or `null` `Origin` POST is 403; a WebSocket echo round-trips; `GET /health` on the worker
    host still returns health JSON; a reserved port (3000) is 403 well under 5 s and never reaches
    the fixture; a closed port is 502 well under 5 s; a chunked or over-2 MiB body returns intact. A
    local run does not prove hosted DNS/TLS/providers, the native Containers path, or no-wake.
24. **Downloaded runtime start and restore.** A fresh `downloaded` start runs the selected CLI and
    wrapper. A snapshot captured with runtime A, restored with runtime B, runs only B: A never
    reaches `hello`. User files and configuration stay. Missing release configuration fails before
    provider creation rather than falling back to a baked runtime.
25. **Downloaded runtime startup failure.** An unauthorized download or a failed CLI probe fails
    queued work promptly with `runtime_<code>`, before the first-connect timer. If the bootstrap
    exits before the first PID 1 check of a repository start and the provider failure wins, one
    in-attempt image start runs first. `base_incompatible` after a restore starts the next
    allocation from the image, also when the report arrives before `launch` returns.

Fault scenarios use existing harness faults (container kill, pause, socket recycle through the
wrapper's SIGUSR1 handler) plus harness additions for Kilo and wrapper process kill. Timer overrides keep long scenarios short. A local run does not prove
provider stop reliability, billing or hosted timing; those are checked on a deployed test Worker.

## 12. Accepted risks and out of scope

- A delivery retried after an unclear failure can make Kilo process a prompt twice.
- A turn submitted again after a Kilo restart can cost a second model request when the first one
  reached the provider but produced no output yet.
- The cause of the Kilo hang is inside Kilo and is not fixed here; the restart only recovers it.
- A legitimate operation that remains completely silent for 20 minutes is interrupted,
  including long-running tools. This is a resource policy, not proof the operation was broken.
  The separate native execution cap is 12 hours and the lost-outcome Session backstop
  is 12 hours 5 minutes. Observation gaps use bounded runtime recovery instead of claiming
  the session made no progress.
- A prompt frame lost when the socket breaks stays `accepted` until the next outcome or the backstop.
- Notifications are best effort; the Session DO backstop bounds a lost one.
- An unconfirmed provider stop is logged; the container may run until the provider stops it.
- Until the bootstrap execs the supervisor, the artifact grant is in the PID 1 argv and in provider
  start metadata. Its narrow scope and short expiry bound the exposure.
- A restored snapshot is trusted like its owner's own container. The bootstrap does not defend
  against a replaced host tool in the root filesystem.
- Remote native qualification of `downloaded` is pending: restore from A to B, install time on the
  minimum instance, and provider retention of start metadata.
- A killed container is not found by polling the provider. It is a wrapper connection that does not
  return. The user waits at most the reconnect window, then the message fails `connection_lost`.
- The reconnect window is short so a queued message does not wait long on a wrapper that is gone. A
  live wrapper reconnects within seconds (backoff 1 s to 30 s; supervisor restart 1 s to 16 s), but
  one cut off from the Sandbox DO for longer than 90 s, for example during a platform outage, loses
  its accepted turn (`connection_lost`).
- Sibling chats in one directory are not compared for profile environment differences: `ensure`
  guards only the credential class and the MCP set, and the last `installCredentials` frame decides
  the desired environment after the next restart. This predates the directory-key flip for legacy
  shared directories.
- Out of scope: Kilo and model-provider retry policy, full workspace snapshot recovery after sandbox
  loss (saved worktree-change patches are restored), the retired legacy plane.

### Mandatory credential containment

All sandbox providers require credential containment, including local development.
The former environment opt-out no longer changes execution.
Sandbox processes receive aliases and scoped proxy handles; upstream tokens stay in trusted services.
Provider adapters own interception and identity verification. Shared brokers own authorization and forwarding.
Direct grants remain readable for cleanup but cannot execute or renew.
On activation, saved non-contained allocations stop and their grants retire before replacement.
A new preparation after stop creates a contained allocation. Sessions retain their logical identities.
Earlier branch work recorded live Vercel identity and GitHub checks.
The shared admission refactor has local tests only; those earlier checks do not verify this change.
Maximum payload and duration compatibility still require verification before production rollout.

## Customer billing schema maintenance

The customer billing schema owner is `packages/session-ingest-contracts/src/cloud-agent-billing.ts`.
The standalone wrapper image copies only its wrapper and shared service files.
After changing that schema, refresh its tested local copy from the repository root:

```sh
cp packages/session-ingest-contracts/src/cloud-agent-billing.ts services/cloud-agent-next/src/shared/cloud-agent-billing.ts
```

The mirror test requires exact source equality. Verify the standalone Docker wrapper build after schema changes.

### Runtime proxy origin proof rollout

Origin proof support ships in two releases. Deploy the compatibility release fully
before merging the enforcement release. A PR merge alone is not the deployment gate.

1. **Compatibility:** Containers outbound and Vercel network policies add
   `x-kilo-runtime-proxy-origin`. The facade, Session DO, Sandbox DO RPC inputs and
   Session Sync authorization binding accept and forward the optional proof.
   Allocations do not require proof yet. Session Sync still omits the proof when
   it calls the authorization binding, so its deployment order does not matter.
2. **Enforcement:** Deploy Session Sync proof forwarding before Cloud Agent.
   Cloud Agent then marks new allocations and requires their platform proof
   for owners in `RUNTIME_PROXY_ORIGIN_ENFORCE_IDS` on providers whose egress adds it.
   Existing allocations remain exempt until they stop. Production `wrangler.jsonc`
   does not set the list, so the release enforces nothing until an operator sets it.
   Enroll a test user or organization first, then set `*`.

Before the enforcement release, verify that every active Cloud Agent version has
the compatibility readers and outbound proof injection. Search Worker logs for
`runtime_proxy_origin_proof_unavailable`: each line is an egress that sent no proof.
Also run one live Vercel sandbox request that sets its own
`x-kilo-runtime-proxy-origin`. The facade must receive only the injected proof.
Readers treat a value that is not exactly one proof, such as a joined duplicate,
as absent. Keep the releases separate;
deploying both PRs together removes the compatibility boundary. For a rollback after
enforcement, use the compatibility release as the Cloud Agent rollback target.

Automatic deployments run Session Sync before Cloud Agent when both services change.
Cloud Agent also waits for Session Ingest when that dependency is selected.
A failed prerequisite blocks Cloud Agent. For single-Worker manual deployments,
deploy Session Sync first.
Keep Session Sync proof forwarding active until Cloud Agent has rolled back.

### Containers allowlist and runtime facade

New Containers allowlist allocations include the Worker runtime facade, Session Sync, and required repository hosts.
Model, backend, and ingest upstreams remain behind the Worker facade. The wrapper receives a bound proxy handle before preparation.
A legacy grant fails with `credential_upgrade_required`. A failed handle mint fails a per-session prepare and sends no prepare frame. An adopted worktree scope keeps serving its usable canonical handle.

An active allocation keeps its exact persisted allowlist. `matchesActiveEgressPolicy` recognizes the previous direct-upstream baseline
only when the requested destinations and audit setting are unchanged. It never broadens or rewrites the active pin.
The next allocation uses the facade baseline after the previous allocation stops.
Remove this compatibility comparison only after every pre-facade allocation is confirmed stopped, including hibernated Durable Objects.
A release age or a successful new allocation does not prove that condition.
