# cloud-agent-next local E2E harness

Drives the real `pnpm dev:start cloud-agent` stack end-to-end — Worker,
Durable Object, Sandbox container, wrapper, and **real kilo** inside the
sandbox. Only LLM inference is deterministic: selecting
`kilo/fake-deterministic` makes the local Next.js gateway proxy kilo's
OpenRouter-shaped calls to `test/e2e/fake-llm-server.ts`.

Not wired into `pnpm test` / CI — this is for local confidence during the
cloud-agent-next refactor.

## One-time setup

1. Copy `.dev.vars.example` → `.dev.vars` and fill in local values.
   Leave `KILO_OPENROUTER_BASE` pointed at local Next.js (`@url nextjs/api`).
   Control-plane scenarios need no extra enrollment: interactive
   `cloud-agent-web` creates always route to the control plane, and
   control-plane browser creates always create a worktree. Worker settings come
   from this service's `.dev.vars`, not driver environment overrides; the
   unannotated template entries pass through matching root `.env.local` values
   during `pnpm dev:env`. Configure the Worker before starting it, or restart it
   after changing these values.
2. Ensure local Postgres is up and root `.env.local` defines `POSTGRES_URL`
   (or export `DATABASE_URL`) — the driver inserts a test user row via
   `@kilocode/db`.
3. Start the stack. The `cloud-agent` group already includes `fake-llm`:

   ```bash
   pnpm dev:start cloud-agent
   ```

   Startup publishes the current wrapper and pinned CLI artifacts to local Wrangler R2 and downloads
   them into each new runtime-free sandbox. The first start needs registry access, Bun and Docker;
   subsequent starts reuse verified CLI tarballs in `.wrangler/state`. ARM hosts need amd64 emulation.
   Restart the Worker after wrapper changes. There is no preinstalled local-image exception.

   Keep `container-usage-meter` enabled: sandbox admission requires it even when
   inference is fake. After migrations, seed the local-only compute catalog with
   `pnpm dev:seed cloud-agent:billing-skus` (synthetic test prices; existing SKUs
   are preserved). Set `E2E_FUNDED=1` on driver commands to create test users with
   sufficient compute credit. The sandbox setup script provisions both defaults.

   Selecting `kilo/fake-deterministic` is enough to hit fake-llm through
   Next.js. A real-model session (`kilo-auto/efficient`, etc.) uses the same
   Worker URL and does not need a restart.

If a Kilo Cloud sandbox image build fails with a certificate error while
downloading `glab`, see [Docker build TLS trust](../../../../.kilo/skills/cloud-agent-sandbox/SKILL.md#docker-build-tls-trust).

## Sandbox v1 SDK Factory check

Start the local cloud-agent and UTS stack with `pnpm dev:start cloud-agent uts`.
Use the per-worktree database and billing fixtures from the setup above. Mint three
PATs on local UTS for the same funded test user, one for each of
`sandboxes.v1.read`, `sandboxes.v1.use`, and `sandboxes.v1.config`.
Pass them in `SANDBOX_E2E_READ_PAT`, `SANDBOX_E2E_USE_PAT`, and
`SANDBOX_E2E_CONFIG_PAT`. Set `SANDBOX_E2E_URL` to the loopback URL for
`cloud-agent-next` from `pnpm dev:status --json`.

```bash
pnpm exec tsx services/cloud-agent-next/test/e2e/sandbox-v1-sdk.ts
```

The check reads the live OpenAPI document, runs the sandbox workflow using one
use PAT, and verifies scope selection through profile CRUD. It deletes both
resources and checks that they are gone. It uses `kilo/fake-deterministic` for
inference and fails when a required local service or credential is missing.

## Local acceptance check (manual QA)

One command proves the documented local stack can complete a Cloud Agent turn and serve it to a
browser, using the same rollback-safe credential paths as production:

```bash
pnpm --filter web exec playwright install chromium   # once per machine
KILO_PORT_OFFSET=auto pnpm dev:start --no-attach cloud-agent
pnpm dev:seed cloud-agent:billing-skus   # once per local database
pnpm dev:check:cloud-agent
```

`pnpm install` adds the Playwright package but not its Chromium binary. The check verifies the
binary before it starts a session and stops with the install command if it is missing.

The check waits for the Worker, the Web app, and the fake model to answer, so it can run
immediately after `dev:start` returns. It then starts a fake-model session, completes a cold turn
and a warm follow-up on the same workspace, loads the transcript at `/cloud/chat?sessionId=…`, and
opens the session in two browsers. It renames the session in the first browser and requires the
second browser to show the new title through the Session Ingest relay without a reload. It writes
screenshots and `session.json` to `.e2e-evidence/cloud-agent-check/`, deletes the session and its
local row, and exits non-zero on the first failed step. Set `CLOUD_AGENT_CHECK_KEEP=1` to keep the
session for inspection.

## Kilo v2 drain checks

Drain completion applies only to Kilo v2 (`0.0.0-v2-85` or newer), not the default v1 runtime.
Select a local test organization before starting the stack. The driver user must have membership
in that organization. Startup downloads the verified pin from `PINNED_CLIS.kilo2`.
Opt into its drain scenarios with `E2E_KILO2_DRAIN=1`:

```sh
export E2E_ORG_ID=<organization-uuid>
export E2E_USER_EMAIL=<funded-member-email>
node services/cloud-agent-next/scripts/prepare-kilo2-local.mjs "$E2E_ORG_ID"
E2E_KILO2_DRAIN=1 pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts drain-background-child _
```

Set `WORKER_URL` and `FAKE_LLM_URL` to the ports reported by `pnpm dev:status --json`.
Without this opt-in, v2-only drain scenarios report unsupported rather than changing v1 expectations.

For focused manual acceptance, run these one at a time (reuse the port overrides
above and set `E2E_FUNDED=1`):

```sh
pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts cold-hot echo:drain-smoke --timeout-ms=90000
E2E_KILO2_DRAIN=1 pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts drain-linked-child task:parent1:child1 --timeout-ms=90000
E2E_KILO2_DRAIN=1 pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts drain-background-child background-task:parent2:child2 --timeout-ms=90000
pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts queue-while-busy _ --timeout-ms=90000
pnpm exec tsx services/cloud-agent-next/test/e2e/run.ts interrupt-mid-stream _ --timeout-ms=90000
```

Use fresh child tags on repeated drain runs. Both child scenarios assert no
completion callback during an eight-second hold, then completion after release;
the background case also requires a parent reply before the child is released.
Local teardown proves exclusive sandbox ownership and stops both the primary and proxy before
deleting native roots, so sequential runs do not accumulate containers.

## Credential containment

Containment is mandatory for all sandbox providers, including local development.
Sandboxes receive scoped aliases and runtime proxy handles, never platform-managed upstream tokens.
Provider adapters authenticate sandbox requests; shared services authorize and forward them.
Missing containment support fails preparation instead of selecting direct credentials.

Cloudflare's outbound handler intercepts ports 80 and 443. Sandbox-facing endpoints
must traverse that handler. Start `cloudflare-git-token-service` with its capability
encryption configuration. Modern resource-token issuance is required.
Vercel uses its verified team issuer and physical session ID for managed SCM admission.

Saved non-contained allocations must stop before a contained replacement starts.
Old grants remain readable for cleanup but cannot authorize execution or renewal.

For a repository without `README`, pass an existing file path to the containment scenario:
`run.ts contained-credentials package.json`. The default `_` reads `README`.

### Portable SCM broker checks

Run the local Workers checks without starting a sandbox or shared services:

```bash
KOJO_SLOT=2 pnpm --filter cloud-agent-next exec vitest run --config vitest.workers.config.ts test/integration/scm-broker-parity.test.ts test/integration/scm-broker-admission.test.ts test/integration/sandbox-control-v2-credentials.test.ts
```

The parity suite calls both adapters, alias resolution, and real token-service redemption.
Credential stores, Vercel identity contracts, namespace transport, and upstream responses are synthetic.
GitLab uses integration OAuth identity/version pins; Bitbucket uses an OAuth credential identity pin.
The tests cover project/repository operations, identity/traversal denial, manual redirects, and a
2,097,169-byte GitLab push. The lifecycle suite uses real DO storage and synthetic provider adapters.
It verifies reconstruction, mixed scopes, all-request admission, release, and failed policy publication.
Registered Vercel routes and native unrestricted cases cover configured GitLab port 8443 and wrong-port denial.
Native restricted egress keeps its existing non-default-port denial.

Live Vercel GitHub checks passed for clone, fetch, push dry-run, and a model-backed
checkout read. Invalid aliases, missing identity, and a foreign sandbox identity
were rejected. See [local setup evidence](../../scripts/setup-local-vercel.md).
GitLab and Bitbucket parity checks remain synthetic. Maximum ingress sizes and
long-duration forwarding remain unverified. Native HTTP/high-port startup guards
remain required; host Docker routing is not a containment substitute.

## Cloud fixture provider (K1 contract)

`fixture-provider.ts` implements the Cloud side of K1's versioned fixture
provider (`Kilo-Org/kilocode` `packages/kilo-e2e/schema/*.v1.json`) for both the
local and hosted Cloud lanes. It is local/manual test infrastructure, never a
production endpoint, and refuses any non-loopback origin or database.

K1 invokes it as a subprocess with a file-path protocol and no credentials on
argv:

```bash
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  prepare --request <provider-request.json> --result <prepare-result.json>
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  cleanup --request <cleanup-request.json> --result <cleanup-result.json>
```

The request contains `runId`, `lane`, `fakeLlmScope`, `descriptorPath`,
`projectDir`, and the per-run XDG `state` directories. It may also carry the
optional `scenarioId`. A Cloud `session.open` prepare seeds the workspace with
`__fake__:idle` so the IDE opens stored state; `prompt.stream` creates an empty
workspace so the IDE prompt is the session's first turn. `prepare-lanes` and
requests without a scenario id keep the seeded default. A run id is 1-55
characters of letters, digits, underscore, or dash: `scopeForRun` prefixes
`kilo-e2e-` and the fake LLM caps a scope token at 64 characters. `prepare` writes the
descriptor atomically with mode 0600, refuses a scope other than
`kilo-e2e-<runId>`, and returns the K1 `ProviderPrepareResult`. K1's default
provider timeout is 30 seconds; a Cloud-lane `prepare` creates a hosted
workspace through the real stack, so a consumer that needs more headroom raises
`provider.timeoutMs`.

One local command prepares both lanes and prints a machine-readable summary:

```bash
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  prepare-lanes --run-id local-$(date +%s) --out dev/logs/fixture \
  --git-url https://github.com/octocat/Hello-World.git
```

Descriptor mapping:

- `origins` come only from `pnpm dev:status --json`; the gateway origin includes
  `/api/v1`, and optional session-ingest/event-service origins are present only
  when those services are up.
- `credentials.apiKey` is the local fixture user bearer; the user is reused
  across runs, while profiles, workspaces, and sessions stay run-scoped. It is
  never printed.
- `project.model` is `kilo/fake-deterministic`, `project.seed` is derived from
  the run id, and `project.gitUrl` is the caller git URL for `lane=cloud` and
  `file://<projectDir>` for `lane=local`.
- `resources` is populated only for `lane=cloud` from a run-owned profile and
  hosted workspace/root session.
- `cleanup.ids` records the profile, workspace, cloud/native session, and the
  fake-LLM scope; `cleanup.token` is mirrored into the profile description as
  the ownership marker.

Observe/gate hooks are scoped to the descriptor's run; a tag must be the scope
or start with `<scope>-`:

```bash
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  observe --descriptor <descriptor.json> --tag kilo-e2e-<runId>-stream
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  gate --descriptor <descriptor.json> --tag kilo-e2e-<runId>-stream --wait-ms 120000
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  release --descriptor <descriptor.json> --tag kilo-e2e-<runId>-stream
pnpm --filter cloud-agent-next exec tsx test/e2e/fixture-provider.ts \
  directives --descriptor <descriptor.json> --token <scenario token>
```

`directives` prints the run-scoped `open` (`idle`), `stream` (`echo:<token>`),
and human-required permission (`file:write`) directive texts. Drivers prepend
nothing further; the scope marker is what makes the fake's counters and gates
run-local.

`cleanup` (with `--descriptor`) is safe to run twice: an absent descriptor is a
clean no-op, already-removed resources are reported as removed, a workspace is
deleted only when its persisted owner, profile, and root session match, and a
foreign or uninspectable resource becomes a leftover with a failed result
instead of being deleted. Run it with `--remove-descriptor` to mirror the K1
coordinator after a clean result.

Scope checks:

```bash
pnpm --filter cloud-agent-next run typecheck:fixture
pnpm --filter cloud-agent-next exec vitest run test/unit/e2e/fixture-contract.test.ts test/unit/e2e/fixture-provider.test.ts
pnpm --filter cloud-agent-next lint
pnpm --filter cloud-agent-next check:duplication
```

Stack-down, a `POSTGRES_URL` that is not the discovered local postgres, or a
non-loopback origin each fail before any resource is created (or deleted) with
the concrete cause; there is no skip or production fallback.

## Running

### Hosted multi-repository staging proof

This is an opt-in HTTP scenario, not part of the local or deployed matrix. It
requires an operator-approved staging Cloud Agent Worker with the E2E allocation
inspector, a staging backend for control tokens and stream tickets, the matching
staged Git token broker, and a fake LLM running the `file-read-pair` directive.
The standard deployed E2E stack shares production resources; do not use it or
any live fixture for this check. The scenario does not provision or deploy
anything, read project env files, or substitute a default endpoint or repo.

Provide a dedicated funded staging organization member, an authorized profile,
and one GitHub App workflow installation with a primary and additional repo. Add
a distinct single-line non-secret marker to each repo's default branch. Markers
are 8-128 characters from `A-Z`, `a-z`, `0-9`, `_`, `-`; use repos with different
leaf names. The read tool resolves `markerPath` under each repository's checkout
directory, relative to the workspace root. A fixture configuration looks like:

```json
{
  "target": "staging",
  "workerUrl": "https://stage-worker.example.invalid",
  "backendUrl": "https://stage-backend.example.invalid",
  "organizationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "integrationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "profileId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "primary": { "fullName": "fixture-org/primary", "markerPath": "marker.txt", "marker": "fixture-primary" },
  "additional": { "id": 12345, "fullName": "fixture-org/additional", "markerPath": "marker.txt", "marker": "fixture-additional" },
  "verifySibling": true,
  "verifyIdle": true
}
```

Use a separate mode-600 auth JSON file with `token` (the fixture member's
ordinary personal Kilo API token) and `e2eInternalApiSecret` (the staging
inspector secret, not a production secret). Invoke from the repository root:

```sh
E2E_HOSTED_MULTI_REPO_FIXTURE=/path/to/staging-fixture.json \
E2E_HOSTED_MULTI_REPO_AUTH_FILE=/path/to/staging-auth.json \
pnpm --filter cloud-agent-next exec tsx test/e2e/hosted-multi-repository.ts
```

The driver probes catalog version `1` and the selected ID/name, replays the
same promptless create, checks that no turn, physical allocation or billing
interval appeared, then proves both marker contents in a single first turn.
`verifySibling` defaults to true and checks the same files and physical
allocation through a second root. Set it false only if the staged provider does
not support siblings. `verifyIdle` defaults to false; enable it on a stage with a
predictable idle deadline to verify passive stop and a new physical allocation
for the same workspace and session. The runtime inspector reads persisted
allocation state, not provider liveness. The driver deletes run-created
workspaces with `deleteWorktree`; if a create response is lost, use the printed
operation key to correlate and reclaim its staging workspace.

To document the result, retain the run output and record the actual Cloud Agent,
Git token broker, backend, fake LLM, and runtime revisions. Correlate the
printed catalog window and workspace IDs with staging traces to confirm there
were no provider creates or billing starts during catalog lookup and promptless
registration/replay. For idle evidence, confirm the provider stop was due to
idleness. Record any explicitly skipped checks as not verified. A local test
pass, a worker name without isolated staging bindings, or a staged fixture
description alone is not staged evidence.

### Saved profiles on Kilo v2

With this worktree's Kilo v2 stack running, execute:

```bash
E2E_ORG_ID=<local-v2-org-uuid> E2E_USER_EMAIL=<funded-local-member-email> \
  RUN_SKILLS_SH_INSTALL_TEST=1 pnpm exec tsx services/cloud-agent-next/test/e2e/profiles-local.ts
```

The driver discovers local ports and refuses a database outside this stack.
It needs migrated PostgreSQL, sandbox billing SKUs, the usage meter, and
`AGENT_ENV_VARS_PRIVATE_KEY` in `services/cloud-agent-next/.dev.vars` before Worker
startup. The driver uses that same key, not an exported driver-only value.
The organization must be in the Worker's `RUNTIME_KILO2_ORG_IDS` list. The
local user must already belong to it. The driver uses browser-origin creation
to select Kilo v2 and checks the running harness before reporting success.
It creates a synthetic saved profile and tests variables, encrypted secrets, ordered setup,
instructions, custom agents, custom and marketplace skills, skill companion
files, local and remote MCP credentials, disabled entries, slash-command catalog
delivery, command arguments, subtask commands, sibling reuse, and native restart.
It verifies `KILO_USE_RELEASE_CONFIG=1` on the pinned v2 server, executes repository
`.kilo` commands and skills, discovers repository agents, and ignores `.kilo2` commands.
It checks native skill loading and the shared profile configuration in sibling
sessions. An empty browser sibling must inherit the command catalog and profile
association before its first message, then execute a command as its first turn.
The optional flag also installs `vercel-labs/skills@find-skills` through the real
skills.sh installer. Only model inference uses the deterministic fake.
The driver deletes its workspace and profile after the run.
The entire run has a 180-second deadline. Individual step waits cannot extend it.

Typecheck the driver with
`pnpm --filter cloud-agent-next exec tsgo --noEmit -p tsconfig.profiles-local.json`.
The web profile router and profile-session-config suites separately cover profile
management, ownership, repository/default layering, and import/export contracts.

### Native supervision acceptance fixtures

With the deterministic model selected, send a native `/goal` command whose objective
is one of the following. Use a fresh alphanumeric/hyphen/underscore tag for every run.

| Objective | Native workload after the initial execution closes |
|---|---|
| `__fake__:supervision:<tag>:progress:660` | Runs three 220-second native tools, emits progress between them, then reports the goal complete after 11 minutes. Model requests remain shorter than the gateway's ten-minute limit. |
| `__fake__:supervision:<tag>:stuck:1800` | Holds the model response without output for up to 30 minutes. The wrapper's production 20-minute no-progress deadline should cancel it first. |
| `__fake__:supervision:<tag>:silent:300` | Runs a silent five-minute `bash` sleep with a 330-second native timeout, then reports the goal complete. |

The first execution runs one harmless bootstrap command and finishes its assistant
reply. The fixture begins its workload only after a later native user message appears
after that reply, so the initial `/goal` instruction cannot substitute for autonomous
continuation. The fake shares the ordinary Node/Worker implementation; it adds no
production goal tracking. Stream timers are released on model-request cancellation.
Silent tools are limited to 540 seconds because Kilo 7.8.1 caps `bash` at ten minutes.

These directives provide workloads, not acceptance verdicts. Capture the first
Cloud message's terminal outcome before evaluating the autonomous interval. Prove
the built wrapper hash, allocation/container identity, active heartbeats and lease
renewal through the interval; after completion or timeout, observe the unchanged
ten-minute idle policy. For the stalled case, check the retained/displayed
`no_progress` reason and recovery with a fresh message in the same chat.

Fast native fixture checks use one- to three-second workloads and an explicit abort for the
stall. They prove the fixture's continuation and cleanup contracts, not production
timer or sandbox acceptance:

```bash
cd services/cloud-agent-next/wrapper
KILO_781_BINARY=/path/to/isolated/kilo-7.8.17 bun test --max-concurrency=1 src/control-plane/kilo-supervision-fixture.real.test.ts
```

The local production-timer driver discovers this worktree's ports, uses the seeded
GitHub-enabled account, checks the pinned Kilo CLI and the running wrapper hash, and records
native continuation, unchanged Cloud outcomes, allocation activity and physical
idle shutdown. It leaves the stopped chat available for browser/recovery checks:

```bash
E2E_WRAPPER_SHA256=<sha256-of-reviewed-minified-control-plane-bundle> \
  pnpm exec tsx services/cloud-agent-next/test/e2e/supervision-local.ts \
  progress dev/logs/supervision-acceptance/progress-unique-run
```

Use `stuck` or `silent` for the other cases. Provide a new evidence directory for
each run. Its local creation credential lasts four hours so a later recovery check
does not inherit the ordinary driver token's one-hour expiry. These checks take
roughly 21, 30 and 15 minutes respectively and retain
the production timers. Freeze source until all timing cases finish.

> **Non-zero port offset:** except for `multichat-real.ts` and `supervision-local.ts`, the drivers below use
> the default ports (`8794`/`8811`), which only match a zero-offset session. For any other
> session, first read the offset from `pnpm dev:status --json`
> (`portOffset` field), then prefix every driver invocation with
> `WORKER_URL=http://localhost:<8794 + portOffset>` and
> `FAKE_LLM_URL=http://localhost:<8811 + portOffset>`. Without these the
> driver silently hits the wrong Worker/fake-LLM and every scenario fails
> at connection. See the env-var table below for the full list.

Real-model multichat acceptance (`kilo-auto/efficient`):

```bash
pnpm exec tsx services/cloud-agent-next/test/e2e/multichat-real.ts \
  --auth /path/to/private-auth.json \
  --out dev/logs/multichat-new-run \
  --rounds 3
```

This driver discovers the existing local stack's ports and requires an already
funded test user; control-plane and worktree creation need no enrollment. Pass
credentials only through an owned mode-600 auth file, never as a command-line
token. The output directory must not already exist. Bootstrap is API-assisted;
sibling creation, sends, and Stop use the real web endpoints. Three chats
exercise repeated shared file writes/reads, native tool overlap, Stop isolation,
and post-Stop follow-ups.
Private reports and transcripts are retained; chats and sandboxes are not deleted
automatically. See the known CLI 7.4.20 limitation under Troubleshooting.

Official SDK basic-chat acceptance (pinned `@kilocode/sdk/v2` `7.8.17`):

```bash
pnpm --filter cloud-agent-next exec tsx test/e2e/sdk-basic-chat.ts
```

This uses a funded ephemeral local user and sends only `Authorization: Bearer ...`
to `/kilo`; prompt mutations therefore pass through real public balance
validation rather than the legacy lifecycle driver's tRPC bypass header. Because
`client.session.create()` is deliberately unsupported by the basic facade, the
driver first materializes one owned root through the existing lifecycle setup,
then proves SDK attach/chat behavior: warm and cold projected reads, cold event
wake-up plus `promptAsync()`, intentional `prompt()` rejection, active `abort()`,
stable warm/cold message pagination, and selector rejection without transcript mutation.
It stops owned sandbox families and releases any fake-LLM gate in cleanup.

Hosted native facade acceptance (production-shaped `/kilo` surface):

```bash
pnpm --filter cloud-agent-next exec tsx test/e2e/native-facade-acceptance.ts
```

This driver runs against the real local Worker, real Durable Objects, real
Postgres, a real Docker sandbox and the real `kilo serve`, faking only the LLM.
It proves discovery/pagination, live stream integrity, native questions and
human-required permissions, the `kilo.native.fence` snapshot boundary,
same-key start replay with changed-intent rejection, abort of one in-flight turn,
cold no-wake reads and message-triggered recovery. Results land in
`dev/logs/<runID>.json` (`NATIVE_E2E_REPORT` overrides the path). Checks that
prove an owned acceptance criterion fail rather than report `blocked`.

Automatic idle shutdown is a separate invocation. It needs the interactive
idle window shortened without changing the session's IDE origin, so set
`CONTROL_PLANE_TIMER_DIVISOR=10` in `services/cloud-agent-next/.dev.vars`,
restart the stack (the divisor also shortens the reconnect window, so do not mix
this leg with long sequences), and run:

```bash
NATIVE_E2E_IDLE_LEG=1 pnpm --filter cloud-agent-next exec tsx test/e2e/native-facade-acceptance.ts
```

The leg creates its own `desktop`-origin session, waits for Cloud's own idle
deadline to reclaim the sandbox, proves detail/transcript/attach read without
waking it, then resumes it with ordinary input.

Focused lifecycle scenario:

```bash
tsx services/cloud-agent-next/test/e2e/run.ts [--api=unified|legacy] [--timeout-ms=<n>] <lifecycle> <conversation>
```

`--timeout-ms=<n>` sets one finite, positive overall deadline for the selected
scenario. It is accepted for exactly the names in the shared registry
(`SHARED_SCENARIOS`); every runnable scenario is a shared definition now. The
flag is rejected for any other name; it is not a per-operation timeout.

Examples:

```bash
tsx services/cloud-agent-next/test/e2e/run.ts cold echo:hi
tsx services/cloud-agent-next/test/e2e/run.ts cold-hot echo:hi
tsx services/cloud-agent-next/test/e2e/run.ts worktree-chat _
tsx services/cloud-agent-next/test/e2e/run.ts worktree-multi-chat _
tsx services/cloud-agent-next/test/e2e/run.ts long-conversation echo:cold
tsx services/cloud-agent-next/test/e2e/run.ts leave-and-return _
tsx services/cloud-agent-next/test/e2e/run.ts hot echo:hi
tsx services/cloud-agent-next/test/e2e/run.ts external-kill echo:hi
tsx services/cloud-agent-next/test/e2e/run.ts kill-mid-flight hang
tsx services/cloud-agent-next/test/e2e/run.ts wrapper-freeze-settled-reap _
tsx services/cloud-agent-next/test/e2e/run.ts control-socket-recycle-boot _
tsx services/cloud-agent-next/test/e2e/run.ts question-idle-resume _

# Preview HTTP (local Docker only): boots a control-plane session, starts the
# owned-container Node fixture, and drives the hostname-dispatched preview
# proxy. The running Worker must set PREVIEW_HOST_SUFFIX=localhost in its
# .dev.vars; the scenario fails immediately if dispatch is off. Requests carry an explicit
# `Host: p<port>-<hex>.localhost` and a manual cookie jar. Needs
# Runtime inspection through `controlPlaneRuntime` is required, so it is `unsupported` on the HTTP profiles. See
# "Preview HTTP (hostname dispatch)" below.
tsx services/cloud-agent-next/test/e2e/run.ts preview-http _

# Queue semantics — the hold is a bounded `slow:60:1000:16` turn (no parked
# gate, no release call); the conversation value is a result label only.
tsx services/cloud-agent-next/test/e2e/run.ts queue-while-busy _
tsx services/cloud-agent-next/test/e2e/run.ts queue-overflow _
tsx services/cloud-agent-next/test/e2e/run.ts queue-interrupt-clears _

# Failure, streaming, and cleanup edge cases.
tsx services/cloud-agent-next/test/e2e/run.ts llm-error boom
tsx services/cloud-agent-next/test/e2e/run.ts chunked-streaming slow:5:50
tsx services/cloud-agent-next/test/e2e/run.ts empty-response _
tsx services/cloud-agent-next/test/e2e/run.ts interrupt-mid-stream _
tsx services/cloud-agent-next/test/e2e/run.ts unknown-model _
tsx services/cloud-agent-next/test/e2e/run.ts large-stream _
tsx services/cloud-agent-next/test/e2e/run.ts concurrent-chats _

# Callback delivery — the scenario opens a callback sink and asserts on receipt.
# The scenarios use unified `start` and register `callbackTarget` after boot
# through internal `updateSession`. Under local Docker
# the sink is a host HTTP server (workerd can POST http://127.0.0.1:<ephemeral>
# on the same host; no tunnel). Over HTTP the sink is the e2e surface
# (`POST /__e2e/callbacks`) and the Worker self-fetches the returned URL. Use the
# cloud-worktree-setup user so GitHub-backed clones have an installation token.
E2E_USER_EMAIL=evgeny@kilocode.ai E2E_GITHUB_REPO=na2-org/hi-how-are-you \
  WORKER_URL=http://localhost:<8794+offset> FAKE_LLM_URL=http://localhost:<8811+offset> \
  tsx services/cloud-agent-next/test/e2e/run.ts callback-completion echo:done
tsx services/cloud-agent-next/test/e2e/run.ts callback-batch-followup _
tsx services/cloud-agent-next/test/e2e/run.ts callback-interrupt _

# Legacy API (prepareSession + initiateFromKilocodeSessionV2 / sendMessageV2).
tsx services/cloud-agent-next/test/e2e/run.ts --api=legacy cold-hot echo:legacy
```

Every scenario is now a shared definition. The long scenarios (`worktree-chat`,
`worktree-multi-chat`, `long-conversation`, `leave-and-return`, `large-stream`,
`concurrent-chats`, `question-idle-resume`) and the `sandboxFaults` scenarios
(`external-kill`, `kill-mid-flight`, `wrapper-freeze-settled-reap`,
`wrapper-freeze-inflight-reap`, `control-socket-recycle-boot`) are all in the
registry, so the matrix runs them:
the fault flows stop or freeze a real container, so they run last. They stay
name-runnable (`run.ts <name> _`) for focused runs; the matrix marks the
capability-gated ones `unsupported`. Long scenarios take
6–30 minutes and require the funded seeded user
(`E2E_USER_EMAIL=evgeny@kilocode.ai`), the offset-prefixed `WORKER_URL` and
`FAKE_LLM_URL`, and `E2E_MODEL=kilo/fake-deterministic`; the new scenarios reject
other models. They use the unified API and run on the control plane.

Matrix (runs the default regression suite):

```bash
pnpm --filter cloud-agent-next run e2e:local
pnpm --filter cloud-agent-next exec tsx test/e2e/matrix.ts --profile local --parallel 2
```

`matrix.ts` is the one matrix runner for every profile (see "The matrix runner"
below): one `run.ts` child per scenario under one pool, each with its own
`E2E_FAKE_SCOPE`. On the local profiles the default pool is the number of
sandboxes the Docker VM holds beside the stack (about 1.5 GiB each), at most 4;
`--parallel` or `E2E_PARALLEL` overrides it and warns when it exceeds that
number. Pass the offset-prefixed `WORKER_URL`, `FAKE_LLM_URL`, and
`KILO_SESSION_INGEST_URL` and `E2E_USER_EMAIL`
when the matrix includes worktree scenarios. The local dev container caps in
`wrangler.jsonc` (6 for the small classes the matrix boots) are sized for a
12 GiB Docker VM; restart `cloud-agent-next` after changing them.

The matrix starts with `cold-hot`, which pays one cold sandbox boot and then
runs several hot same-session turns.

### Workspace MCP authority check

`workspace-mcp-authority-local.ts` follows the built-in `kilo-cloud-agent` MCP
connection of a two-chat workspace through expiry, renewal, a sandbox restart,
deletion of the first chat and a pepper revocation. It sends real MCP
`tools/list` and `tools/call` requests to the local kilo-mcp. Runtime
delegations normally last 24 hours, so add a development-only override to the
local `services/cloud-agent-next/.dev.vars` and restart `cloud-agent-next`:

```sh
RUNTIME_AUTHORIZATION_LIFETIME_MS=480000
```

The Worker reads it only when `ENVIRONMENT=development`; never add it to
`wrangler.jsonc`. Select steps with `WORKSPACE_MCP_STEPS` (default
`expiry,restart`; also `delete-root` and `revoke`):

```sh
WORKSPACE_MCP_STEPS=expiry,restart,delete-root,revoke \
  WORKER_URL=http://localhost:8794 KILO_MCP_URL=http://localhost:8815/mcp \
  pnpm exec tsx services/cloud-agent-next/test/e2e/workspace-mcp-authority-local.ts
```

The script prints one JSON observation per step and does not assert. The run
takes about 15 minutes because it waits for real expiry.

### Teardown

The shared gate (`runSharedScenario`) owns teardown for every profile, so
`run.ts`, the matrix and every child get the same cleanup. After a scenario,
including a failed one, the gate:

1. records every session the scenario's creates report, with its Kilo session id;
2. on the `local` profile, stops each sandbox those sessions provably own,
   primary and `-proxy` together. One sandbox serves one workspace, so every
   workspace, for any user, has its own sandbox derived from its unique session
   id, and the proxy is named after it. Reclaim runs before session deletion,
   while the native roots still prove ownership. A proxy is only reused when
   the same sandbox gets a replacement primary during a test; deleting it then
   is a separate proxy-chaos case;
3. interrupts, then deletes sessions, newest first. This cleanup still runs if
   reclaim fails. Cleanup is idempotent; scenarios can also use their own `finally`.

Step 2 exists because a deleted session only releases its route; the sandbox
otherwise lives until the 10-minute idle stop, and a few dozen scenarios exhaust
the Docker VM. Ownership is proven through the live Kilo root and the
exclusivity check, so a sandbox that still hosts another worktree, or a session
that recorded no Kilo session id, is left running and reported
(`sandbox reclaim: ...`), never killed. The `local-http` and `deployed` profiles
have no Docker access and skip step 2. A child killed by its watchdog skips
its own teardown; after a local run the matrix prints
`Sandboxes still running from this run: <n>` and, when primaries are gone but
their proxies remain, `Orphan sandbox proxies running: <n>`. It never removes
either: a proxy can belong to a test that is still running, or to another
worktree's stack on the same Docker daemon.

Tracking requires a returned session ID. If unified `start` allocates ownership
but fails before returning that ID, the driver cannot automatically cancel it.
Use the failed run's user ID and ownership logs to identify and interrupt only
those sessions; do not infer ownership from container creation time.

Per-run overrides via env vars. Defaults assume a zero-offset session;
for any other offset, compute the real ports from `pnpm dev:status --json`
(worker = `8794 + portOffset`, fake-LLM = `8811 + portOffset`):

| Var | Default |
|---|---|
| `WORKER_URL` | `http://localhost:8794` |
| `FAKE_LLM_URL` | `http://localhost:8811` (host-side view) |
| `E2E_GIT_URL` | `https://github.com/octocat/Hello-World.git` |
| `E2E_SECOND_GIT_URL` | `https://github.com/octocat/Spoon-Knife.git`. Second public HTTPS repository used by `hosted-workspace-contract` to prove a separate workspace sandbox; must differ from `E2E_GIT_URL`. |
| `E2E_GITHUB_REPO` | unset. When set (`owner/repo`), start uses GitHub-app clone instead of `gitUrl`. Pair with `E2E_USER_EMAIL` for the seeded installation. |
| `E2E_USER_EMAIL` | unset (ephemeral `usr_e2e_*`). Set to the cloud-worktree-setup email to reuse that user and its GitHub integration. |
| `E2E_BRANCH` | unset. Optional checkout ref (`upstreamBranch` / `repository.branch`). |
| `E2E_MODEL` | `kilo/fake-deterministic` (the only model the fake serves) |
| `E2E_FAKE_SCOPE` | unset. `[A-Za-z0-9_-]{1,64}` attribution token prepended to every prompt as `__e2e_scope__:<token>`. `fetchFakeRequests` then reads `GET /test/requests?scope=<token>` instead of the global total, so a parallel shard asserts only on its own completions. The fake strips the marker before parsing the directive or echoing, so it never reaches scenario-visible content. A malformed value fails the run. |
| `E2E_INTERNAL_API_SECRET` | unset. Required in the launcher shell for the local HTTP e2e profile (`cloud-agent-next-http`): the render command writes it into the generated `.wrangler/.dev.vars` as the Worker's `INTERNAL_API_SECRET`. The shared rules (`requireE2eInternalSecret`) reject the development default, values shorter than 16 characters, and whitespace; the renderer additionally rejects values outside `[A-Za-z0-9._~-]`, because only it writes a dotenv line. Must differ from production's `INTERNAL_API_SECRET`. The local-HTTP driver resolves it like the deployed driver — the exported value or the auth file's `e2eInternalApiSecret` — so both ends must agree. |
| `DATABASE_URL` | Optional direct database URL override for this harness |
| `POSTGRES_URL` | Repo database fallback loaded from root `.env.local` / `.env` |

If `DATABASE_URL` is unset, the standalone TSX driver loads root `.env.local`
and `.env`, then falls back to `@kilocode/db` `computeDatabaseUrl()`, which
uses `POSTGRES_URL` for local development.

`FAKE_LLM_URL` is how the **driver** reaches the fake server (for
`/test/release`, `/test/gate-status`, `/test/waiters`, and `/test/requests`
side channels). `KILO_OPENROUTER_BASE` stays on Next.js; the gateway routes
`fake-deterministic` to fake-llm. If you changed the fake's port (e.g.
non-zero `portOffset`), set `FAKE_LLM_URL` to the matching host-reachable
view. Next.js picks up the same offset from
`apps/web/.env.development.local`.

The local HTTP e2e profile (`cloud-agent-next-http`) also requires
`E2E_INTERNAL_API_SECRET` exported in the shell that launches it: the renderer
reads `process.env.E2E_INTERNAL_API_SECRET` and writes it into the generated
`.wrangler/.dev.vars`, which becomes the Worker's `INTERNAL_API_SECRET`. The
local-HTTP driver calls the same `bootstrapDeployedProfile()` as the deployed
profile, so it accepts the exported value or an `E2E_AUTH_FILE` whose
`e2eInternalApiSecret` field supplies it; both ends must resolve to the same
value. The value is never written into the service command string, because tmux
mirrors those into `dev/logs/*`. Do not rotate the secret by restarting the
service: `restartServiceInTmux` reuses the pane environment, and the CLI
tunnel-restart path reloads `cloud-agent-next` rather than the HTTP variant. Stop
the HTTP group and start a fresh launcher session with
`E2E_INTERNAL_API_SECRET` exported (the same value the driver uses), and never
type the secret into a logged pane command.

## Local Kilo Integration

`e2e:local-kilo` tests the complete path through a separate local `kilo serve`:

```text
test driver -> local Kilo -> local Cloud Agent stack -> sandbox runtime
```

Start the `cloud-agent` group first. Use an existing funded local account and a
Kilo source checkout with its locked dependencies installed. Select the Bun
version in that checkout's `packageManager` field.

```bash
pnpm --filter cloud-agent-next run e2e:local-kilo \
  --kilo-repo /path/to/kilocode \
  --bun /path/to/pinned/bun \
  --email your-local-test-account@example.com
```

The driver discovers ports with `dev:status`, validates local database ownership,
and creates an owned profile and workspace. It launches Kilo with a separate
`HOME`, all XDG directories, local-only service origins, and an in-memory local
credential. It does not change normal Kilo authentication or load project config.

Coverage is grouped by topic. Every scenario asserts behavior and records
pass/fail in `report.json`; one failure never skips cleanup or an independent
later scenario.

- **workspace** (`workspace.*`): catalog listing, creation and idempotent replay,
  detail, a second session in that workspace, preparation and sandbox-status SSE,
  native snapshot/fence/live delivery, and follow-up turns with persisted
  transcript checks.
- **hosted** (`hosted.start`): a cold hosted start, the same `operationKey`
  replaying idempotently, changed intent under the same key rejected, immediate
  listing, attach while the snapshot is still pending, and `cloud.status` on the
  system feed during start.
- **turns** (`turns.*`): prompts sent while a turn is busy are all persisted
  once and the session ends with a completed reply (the driver does not pair
  replies with prompts; queued prompts may steer a running turn), aborting a slow turn then
  following up, duplicate `messageID` deduplication, provider-error surfacing and
  recovery, a slash command, and native transcript pagination.
- **questions** (`questions.*`): ask, list through `GET /question`, reply, then
  idle with an empty list; a rejection with no request body (regression for
  `6b660026ca`); and a pending question that survives re-attach.
- **validation** (`validation.*`): detached, unknown, and mismatched selectors
  rejected; the `x-kilo-workspace` header selector accepted; an oversized prompt
  rejected while the session stays readable; and invalid prompt bodies rejected.
- **auth** (`auth.*`): a signed-out Kilo gets 401 on hosted start; an account
  without balance gets 402. Both use a second local Kilo with its own `HOME`.

Pass `--only <name>` (repeatable or comma-separated) to run specific scenarios:

```bash
pnpm --filter cloud-agent-next run e2e:local-kilo \
  --kilo-repo /path/to/kilocode --email you@example.com \
  --only hosted.start,turns.queued
```

By default every non-opt-in scenario runs. Two scenarios are opt-in only:

- `real-model` drives `kilo-auto/efficient` for a cold turn and a tool follow-up.
- `idle-stream` holds `/event` on an idle session for about 30 s and asserts no
  `kilo.native.resnapshot` and no close. This is the manual check for the native tail fix, not a
  CI gate.

The local Docker sandbox cannot clone for a second workspace while another
sandbox is alive, so the runner releases one sandbox family before it starts the
next.

The model is `kilo/fake-deterministic`; the sandbox, wrapper, Kilo processes,
Durable Objects, and database are real. The public Git fixture needs network access.
Reports and redacted traces are stored under `dev/logs/local-kilo-*`; `--out`
selects a new evidence directory. Cleanup removes only this run's workspaces,
profile, attachments, and local Kilo processes.

## Deployed profile (`E2E_PROFILE=deployed`)

The deployed profile drives a real deployed Cloudflare stack instead of the
local Docker harness. See [`deploy/README.md`](./deploy/README.md) for the full
deploy reference.

The deployed profile is paused. The e2e Worker binds no production resource and
has no public address; it is reachable only through an Access-protected custom
domain and refuses requests without a valid Access assertion. Running it again
needs that Access application and its service token, staging replacements for
the production Hyperdrive, Session Ingest, usage meter and runtime bucket, and a
backend that signs with `NEXTAUTH_SECRET_DEV` plus a personal token issued by it;
see
[Why the deployed profile is paused](./deploy/README.md#why-the-deployed-profile-is-paused)
and [Closed CI path](./deploy/README.md#closed-ci-path). The stack deploys and
runs only from `main`.

Two Workers, each reachable only at its Access-protected custom domain, both
deployed by the `Cloud Agent E2E` workflow from `main` (never with a personal
Cloudflare login; locally use `render` and `dry-run`):

1. `fake-llm` — Worker + `FakeLlmState` Durable Object running the
   shared `fake-llm-core.ts`; `test/e2e/deploy/deploy-fake-llm.sh deploy` with
   `E2E_FAKE_LLM_HOSTNAME` (no default).
2. `cloud-agent-e2e-test` — private render of this package's Worker;
   `test/e2e/deploy/deploy-e2e-worker.sh deploy` with `E2E_WORKER_HOSTNAME`,
   `E2E_FAKE_LLM_HOSTNAME`, `E2E_ACCESS_AUD` and `E2E_ACCESS_TEAM_DOMAIN`. See
   [`deploy/README.md`](deploy/README.md#closed-ci-path).

The fake Worker's state model: one Durable Object (`new_sqlite_classes`,
migration `v1`). Open streams cannot survive Durable Object eviction, so
`gate`/`hang` directives are unsupported on the deployed profile. The
`/test/*` scenario counters persist per tag, and the persisted snapshot retains
the newest 200 tags by insertion order, evicting the oldest first — a reused
tag that is never re-inserted can be evicted and restart its counters at zero.

Two different fake URL bases — do not conflate them:

- The e2e Worker's provider config (`KILO_OPENROUTER_BASE`) is
  `https://<E2E_FAKE_LLM_HOSTNAME>/api/openrouter`; the renderer derives it.
- The driver's `FAKE_LLM_URL` must be the fake Worker ROOT
  `https://<E2E_FAKE_LLM_HOSTNAME>` with **no** `/api/openrouter`, because the
  scenarios call `/test/requests` (and the other `/test/*` side channels) on it.
  The driver sends the Access service token to that origin and to `WORKER_URL`.

Driver env: `E2E_PROFILE=deployed`, `WORKER_URL` (the Access-protected
hostname; the Worker has no `workers.dev` or preview address),
`E2E_ACCESS_CLIENT_ID` and `E2E_ACCESS_CLIENT_SECRET` (the Access service token,
sent on every request to the Worker and registered on callback targets; set both
or neither), `E2E_BACKEND_URL` (a backend
that signs control tokens and stream tickets with `NEXTAUTH_SECRET_DEV`, not
`https://api.kilo.ai`), `FAKE_LLM_URL`, and a user token from
either `E2E_USER_TOKEN` or `E2E_AUTH_FILE`; optional `E2E_MODEL` (default
`kilo/fake-deterministic`) and `E2E_GIT_URL`. `E2E_USER_TOKEN`, when set and
non-empty, is an ordinary personal Kilo API token issued by that backend and
used as the source credential; it needs no separate `userId` or `email`. The
driver sends it only to the backend: it exchanges it for short-lived control
tokens and uses it for backend requests, including stream tickets. The Worker
never receives it. Otherwise `E2E_AUTH_FILE` must name a mode-600
JSON file carrying the `token` field. When neither supplies a token the run fails
and names both variables. An empty value counts as unset; a whitespace-padded
value is present but rejected, never trimmed.

The admin
bearer for every `/test/*` side channel resolves in order: `FAKE_LLM_ADMIN_TOKEN`
when it is set and non-empty, else the `fakeLlmAdminToken` field of the auth file
named by `E2E_AUTH_FILE`, else a failure naming both options. The resolved value
must be non-empty, must not have leading/trailing whitespace, must not be the
insecure development default `local-fake-llm-admin`, and is never printed. The
deployed bootstrap exports the resolved value into `FAKE_LLM_ADMIN_TOKEN` for the
run, so `releaseGate`, `fetchFakeWaiters`, `fetchFakeRequests`,
`fetchFakeScenarioStatus` and `waitForGateEngaged` authenticate with no extra
configuration; precedence is env then auth file. The deployed profile reads the
auth file at most once and only when a source needs it: never when `E2E_USER_TOKEN`
and `FAKE_LLM_ADMIN_TOKEN` are both set. The
deployed profile never reads `.dev.vars`, root env files, or Postgres. It never
mints JWTs itself: it exchanges the source token for short-lived control tokens
and fetches stream tickets from the live backend.
The `auth-reject` negative probe deliberately signs one **invalid** JWT
(wrong secret); it is used only for that bad-signature probe and is never
presented as a valid credential.

The auth file, named by the optional `E2E_AUTH_FILE`, is JSON
`{ "token", "userId"?, "email"?, "fakeLlmAdminToken"? }` in a mode-600 file:
`token` is required, `userId` is optional (when present it must equal the
`kiloUserId` decoded from the token; when omitted it is derived from it), and
`email` is optional (an omitted value yields no email). The file carries the Kilo
identity and the fake-llm admin bearer as one alternative to `E2E_USER_TOKEN` and
`FAKE_LLM_ADMIN_TOKEN`. The token must be an **ordinary
personal Kilo API token** (the `generateApiToken` family), obtained from the
personal API key or CLI token flow of the backend named by `E2E_BACKEND_URL`.
The driver exchanges it for short-lived Cloud Agent control tokens
(`POST /api/cloud-agent-next/token`) and presents those to the Worker;
stream-ticket requests still use the source token. The Worker accepts those
control tokens and stream tickets only when they are signed with
`NEXTAUTH_SECRET_DEV`, so a token for `https://api.kilo.ai` cannot drive a
passing run.
Session/control tokens, organization tokens, and delegated/runtime tokens are
refused as the **source** with a diagnostic. Neither token is printed. A
`503 Service Unavailable` from the exchange means Cloud Agent token issuance is
disabled on the backend (`CLOUD_AGENT_RESOURCE_TOKENS_ENABLED`).

Exact run command, from `services/cloud-agent-next`:

```bash
E2E_PROFILE=deployed \
WORKER_URL=https://<access-protected-e2e-hostname> \
E2E_ACCESS_CLIENT_ID=<client-id> E2E_ACCESS_CLIENT_SECRET=<client-secret> \
FAKE_LLM_URL=https://<CLOUD_AGENT_E2E_FAKE_LLM_HOSTNAME> \
E2E_BACKEND_URL=https://<backend-signing-with-NEXTAUTH_SECRET_DEV> \
pnpm exec tsx test/e2e/run.ts cold-hot echo:hi
```

Every runnable scenario is a shared definition in `scenarios-shared*.ts`.
Capabilities a scenario declares but a profile does not provide make it
`unsupported`: the run reports `ok: false, unsupported: true` with the missing
capability names, and it never runs with the assertion dropped. `auth-reject`
requires `deployedHttpAuthBoundary`, so it is `unsupported` under the local
profile; the five `sandboxFaults` scenarios (`external-kill`, `kill-mid-flight`,
`wrapper-freeze-settled-reap`, `wrapper-freeze-inflight-reap`,
`control-socket-recycle-boot`) are `unsupported`
deployed, and `kill-mid-flight` also needs the local-only `gates` marker.
The new-plane `kilo-kill-recovery`, `wrapper-kill-recovery`, and
`kilo-hang-recovery` also declare `sandboxFaults` (so they are local-only) plus
`controlPlaneV2` + `controlPlaneRuntime`; `control-plane-callbacks` declares the
local-only `reports` (Postgres); `attachment` declares the unimplemented
`attachments`; `contained-credentials` declares `credentialContainment`, read from
the Worker `.dev.vars`; `preview-http` declares `controlPlaneV2` +
`controlPlaneRuntime` and also needs the local owned-container Node fixture
capability, so it is local Docker only. Only `cold-hot` and `unknown-model`
declare no capability.
Every other scenario that runs under both declares `sessionSandbox`, which both
profiles provide; `auth-reject` and the sandbox-fault scenarios are the exceptions
named above. Container identity stays a capability-gated assertion.

Scenario matrix:

| Shared scenario | What it does |
|---|---|
| `cold-hot <directive>` | One cold turn plus `echo:hot`, `slow:3:50`, `echo:followup` hot turns on one session. Requires positive cold preparation evidence and per-message hot completion evidence, and rejects any hot-turn preparation event. For an `echo:<token>` directive it also asserts the correlated cold text: assistant messages whose `info.parentID` is the cold user message id, their `text` parts selected by `part.messageID`, latest snapshot per part id, joined equals `<token>`. Non-echo directives skip that assertion (`cold-content=skipped(not-echo:<token>)`). Default `240s` per turn. Under the local profile it also proves the cold container persists and no new container appears. |
| `unknown-model` | Starts with `kilo/does-not-exist`; requires fail-closed admission (`Selected model is not available`) with no fake chat completion dispatched. Under the local profile it also confirms on a short delay that no sandbox appeared. |
| `auth-reject _` | Starts no session. Probes the fake Worker directly over HTTPS (every request timeout-bounded): each model route with no bearer → 401; `Bearer not-a-jwt` → 401; a JWT signed with the wrong secret → 401; positive control `GET /api/openrouter/models` with the real `config.bearerToken` → 200; each `/test/*` route without the admin bearer → 401 and with it → 2xx/400/404; crossover both ways (admin bearer on a model route → 401, model token on `/test/*` → 401). It proves the public HTTP auth boundary only: no sandbox credential propagation and no session path. |
| `worktree-chat _` | Creates a worktree chat through the public tRPC surface. Requires the worktree id to correspond to the workspace identity (`workspace_<uuid>` → `worktree_<uuid>`), the session's own scope id, `parentSessionId` null and `autoCommit=false`, then a cold echo boot turn, an idempotent same-key replay (same identities, `replayed=true`), and one hot echo turn with no reported preparation, matching allocation references observed before and after the turn through the capability's bounded present-reference wait, and correlated content. The boot allocation reference is acquired **after** the boot turn completes through that bounded wait with a `240 s` budget, so the wait starts only after the boot turn has completed, not while the sandbox is still cold; the hot-turn read uses the same bounded wait (`waitForPresentAllocation`) with a `30 s` cap plus a `1 s` outer backstop slack, tolerates a transient `null` observation, and hard-fails only when no reference appears within the budget. It proves matching observed references before and after each turn, not uninterrupted presence between observations. It runs under the local Docker and deployed HTTP profiles from one definition and asserts only public-surface, per-chat outcomes. |
| `worktree-multi-chat _` | Boots a root chat, then starts a paced `slow:90:1000:32` turn and waits (budget `60 s`) until that turn is underway: correlated-part liveness for the paced message (transient and empty initialization parts permitted) plus a bounded increase in the fake's aggregate `chatCompletions` counter. The counter is **not** an authoritative paced-request signal: it is attributed to the paced request only under the documented assumption that no auxiliary/title request is in flight in that window, and it cannot distinguish the paced primary request from an auxiliary one. A content-based predicate (correlated non-empty text) was tried and reverted: the paced child's only correlated part can be the empty transient init part, and its streamed content can lag past the wait budget, so the predicate never fired even though the fake had served the request. The laziness baseline is taken only after readiness. It then creates a sibling chat while the turn is still streaming. Requires the root still `queued`/`running` immediately after the create and completing afterwards, the sibling to share one non-null `worktreeId` and `sandboxId` while keeping a distinct workspace/`ses_` identity and its own scope, `chatCompletions` unchanged over a 15 s window (lazy create) and over a same-key replay, the sibling's first turn to report its own `preparing`, and interleaved root-second and sibling-second turns. It proves the shared checkout (the root writes an uncommitted file, the sibling reads it, the root overwrites it, a fresh sibling read echoes the second nonce), sequential question ownership (asked in the root while the sibling is idle, visible only on the root's stream, only the root can answer, and a reconnect replays the still-open question with no new model request), a targeted interrupt of the sibling while the root holds a paced `slow` turn (the root stays nonterminal and then completes, the sibling's turn fails `reason=interrupted`, and the root's allocation reference is unchanged), and a targeted delete of the sibling while the root is active (the sibling's `getSession` rejects and the root accepts and completes another turn). Chat-content isolation scans each chat's streams and a fresh replay stream for the other chat's message ids and, without the `parentID` filter, the other chat's markers. Honest limit: the worktree runtime serializes streaming model turns, so the scenario does not ask a question or start a model turn in one chat while the other streams, and it does not claim concurrent streaming; isolation is per-chat control/state. No `gate`/`hang` is used. |
| `long-conversation [echo:cold]` | One cold `echo:cold` turn plus twelve hot turns (nine `echo:<token>` turns, one paced `slow:2:50` turn, and a real `file:write`/`file:read` pair). Requires the cold turn to complete with a reported preparation and its correlated content, every hot turn to complete without a reported preparation and with matching allocation references observed before and after through the bounded present-reference wait (not uninterrupted presence between observations), and each `echo:` turn's correlated content. Measured behaviour, not history restoration. |
| `leave-and-return _` | Boots, completes a boot echo turn, then leaves the session with no demand. Samples the allocation reference targeting +60 s (must still be the baseline `P1`); the baseline read is the bounded present-reference wait, so it may take up to `30 s` to obtain a present reference and its measured timestamp can be later than +60 s. Then every 15 s for up to a 15-minute budget; it fails closed while `P1` remains and if a different non-null reference appears, and stops once the reference is absent. On resume it requires a reported preparation, a different non-null reference `P2`, a completed turn with its echo marker and — from a fresh replay stream — the boot turn's replayed correlated content. It never names a stop cause: a `null` reference is reported as "the allocation disappeared while unattended", not as a release. |

Run artifact for `cold-hot`: capture the fake `/test/requests`
`chatCompletions` count before and after the run and expect **at least 4 new
completions** across the run (one cold turn plus three hot turns). Record that
delta with the scenario's
`session=workspace_<uuid>; cold=complete; cold-content="<token>"; hot=...` line
and the deployment id from `wrangler deployments list`.

### Public-surface-only evidence

The four shared scenarios above reach the Worker only through `client.ts` tRPC
helpers, WebSocket streams, the fake `/test/*` surface and the `sessionSandbox`
capability. They inspect no Docker files or processes, no worker logs and no
Postgres/`@kilocode/db`, and they call no auth helper directly. Authentication
is profile-specific: the deployed/HTTP path mints no token, while the local
Docker profile authenticates through the same local `mintApiToken` seam as every
other local scenario (`client.ts` → `auth.ts`). The acknowledged transitive
`client.ts → auth.ts → @kilocode/db` import exists, but no new scenario path
uses it.

Honest limits, recorded deliberately:

- `fetchFakeRequests` reads the global counter on a shared fake when no
  `E2E_FAKE_SCOPE` is set, so a single focused run's lazy-create evidence holds
  only while no other run is dispatching. The parallel runner sets a per-shard
  scope, which attributes only that shard's labeled requests; a request the shard
  dials without its prompt marker is unattributed. In `worktree-multi-chat`
  a bounded increase in that counter is the paced-readiness gate; it is
  **not** an authoritative paced-request signal. It is attributed to the paced
  request only under the assumption that no auxiliary/title request is in flight
  in that window, and the fake's aggregate `/test/requests` surface cannot
  distinguish the paced primary request from an auxiliary one.
- `worktree-multi-chat` paced readiness is **correlated-part liveness for the
  paced message** (transient and empty initialization parts permitted) **plus a
  bounded increase in the aggregate `chatCompletions` counter**, budget `60 s`.
  This proves the turn is live and that some request was dialed; it does not
  prove the increase was the paced primary request. A stronger content predicate
  (correlated **non-empty text**) was tried and reverted: live runs showed the
  paced child with `children=1 parts=9 correlated=2 text=1 nonEmptyText=0` (only
  the empty transient init part) while the fake had already served the paced
  request, so the predicate never fired and the counter check was never
  consulted.
- `physicalProviderRef === null` is not a release proof: a `creating` allocation
  and a local probe error also yield `null`. The leave-and-return baseline
  targets +60 s but is acquired through the bounded present-reference wait, so it
  may take up to `30 s` to obtain a present reference and its measured timestamp
  can be later than +60 s; the baseline sample plus "no demand during the
  interval" is what makes the absence meaningful, and the stop cause is never
  claimed from it. Local absence is a coarse signal.
- A missing preparation event proves the absence of *reported* preparation, not
  the absence of attachment.
- The fresh replay stream proves that the DO's persisted event log still replays
  the boot marker ("replayed transcript preservation"), not sandbox transcript
  or model-context restoration. The collector is removal-aware, so a replay that
  removes the content no longer passes.
- Chat-content isolation is a content check only: it does not prove physical
  isolation or that the two chats share one container.
- Cleanup is clean only for the returned-id path. A create that succeeds
  server-side but loses its response, or is aborted, returns no id and cannot be
  cleaned from that call; operation keys make the create idempotent for retry.

Run artifacts for the new scenarios (local Docker profile):

- `worktree-chat`: `session=workspace_<uuid>; ses=ses_...; worktreeId=worktree_<uuid> (matches workspace identity); scope=self; autoCommit=false; allocationRef=<R>; initial=<marker>; hot=no-preparing; hotAllocationRef=<R> (read); replay=idempotent`
- `worktree-multi-chat`: `root=...; sibling=...; worktree=<worktree_...>; sandboxId=<ses-...>; scope=distinct; rootNonterminalAfterSiblingCreate=true; lazyChatCompletions=<before>-><after> (unchanged over <interval>); replay=idempotent; siblingPreparing=true; interleaved=root-second+sibling-second complete; chatContentIsolation=true (no other-chat ids or markers in either chat's streams/replay)`
- `long-conversation`: `cold=prepare; hot=12/12 complete; no-preparing=true; allocationRef stable=<R> (read each turn)`
- `leave-and-return`: `session=workspace_<uuid>; providerRef=<P1>; baselineSample=<P1>@t=<ms>; absentSample=null@t=<ms>; samples=<n>:<ref>@t=<ms>|<ref>@t=<ms>|...; resumePreparing=true; replacement=<P2>!=<P1>; replayedTranscript=<bootMessageId>:<marker>; stopCause=not-read` (every poll sample is reported with its elapsed time, all measured from one interval origin)

### The matrix runner

```bash
pnpm --filter cloud-agent-next run e2e:parallel     # deployed, pool of 4 (what CI runs)
pnpm --filter cloud-agent-next run e2e:deployed     # deployed, serial
pnpm --filter cloud-agent-next run e2e:local        # local Docker
E2E_PARALLEL=all pnpm --filter cloud-agent-next run e2e:parallel
pnpm --filter cloud-agent-next exec tsx test/e2e/matrix.ts --profile local-http --parallel 2
pnpm --filter cloud-agent-next exec tsx test/e2e/matrix.ts --profile local --only cold,worktree-chat
```

The local Docker profile mints a modern control token with a runtime admission.
The `local-http` and `deployed` profiles exchange their source token for a
short-lived control token; `local-http` therefore needs
`SHARED_RESOURCE_TOKENS_ENABLED=true` and
`CLOUD_AGENT_RESOURCE_TOKENS_ENABLED=true` on the local web app.

`matrix.ts` runs every entry in `SHARED_SCENARIOS` under one concurrency pool,
one scenario per child process (`run.ts`), passing each scenario's
`defaultConversation` and `defaultTimeoutMs`. The profile is `--profile`, else
`E2E_PROFILE`, else `local`; `local-http` and `deployed` need no Postgres and
the deployed profile needs no local Docker daemon. The pool is `--parallel`,
else `E2E_PARALLEL` (a positive integer or `all`), else `4` on `deployed` and
the Docker-memory-derived default described above on the local profiles.
`--parallel 1` is a serial run. `--only a,b` runs just those scenarios through the
same pool and accounting. `E2E_LOCAL_HTTP=1` still selects `local-http`.

Each child gets a unique `E2E_FAKE_SCOPE`, so its completions are counted
separately on the shared fake and its `fetchFakeRequests`
"unchanged"/"increased" assertions stay meaningful while other shards dispatch.
The local profile also runs `cold-hot` once more under the legacy API. The
scenarios that stop or freeze a container run last.

Capability-gated scenarios are filtered out up front and are never spawned; the
set is derived per run from `isScenarioSupported(definition, env)`, so a declared
capability gap is a reported skip, not a failure. Local expected-unsupported is
exactly `auth-reject`. The end-of-run output is a machine-readable contract:

```
unsupported: <name>
retried: <name>
Summary: <pass> passed, <fail> failed, <unsupported> unsupported
Wall time: <seconds>s
```

The runner asserts that every registry scenario became a job or an `unsupported`
line and that every job reported, and exits `2` otherwise. Because unsupported
scenarios are filtered before spawn, a non-zero child exit is a failure: exit `1`
if any scenario failed, else `0`. A child that exceeds its watchdog deadline (its
scenario budget plus ten minutes) is killed and reported as a failure. When
`GITHUB_STEP_SUMMARY` is set the runner appends its `Summary:` line to that file.

The matrix retries a scenario once if its failure result line names a known
transient infrastructure fault, such as `Failed query:`, `fetch failed`,
`Stream did not connect`, or a tRPC 502/503/504 response. Earlier logs and
event summaries do not affect retry eligibility. The runner does not retry
children killed by a signal or the watchdog. The retry starts after 60 s in a
fresh child and fake-LLM scope and appears on a `retried:` line. If the second
attempt fails, the matrix reports a failure.

The deployed stack is driven from an operator machine with `run.ts` and
`matrix.ts`; the repository deploys and tests it through the scripts in
`test/e2e/deploy/`. The `parallel` input of `matrix.ts` defaults to `4` and sets
`E2E_PARALLEL`; `only` selects scenarios. The process exit code is the failure.
Use `run.ts <name> _` for a focused single scenario.

The gate's session release is bounded: `interruptSession` (15 s) then
`deleteSession` (45 s), newest first. The 45 s delete bound is a CLIENT budget,
not proof the container was destroyed — a returned teardown can leave the
allocation `stopping`. Capability gaps are reported as `unsupported`, not
failures: the deployed profile marks a Docker-only flow (`sandboxFaults`,
`gates`) `unsupported` and does not spawn it.
When the last root session requires workspace deletion, the gate reads its
workspace and Kilo session ids, then calls `deleteWorktree` with a sole-session
fence and a separate 90 s client budget.

Cold boots contend on container provisioning, so `all` maximises the chance of a
container cold-start timeout showing up as a false failure; the default trades
wall time for stability. On the deployed profile the pool size is an experiment to
recalibrate after an operator run, not a proven live-allocation bound: a
finished scenario can retain its allocation until the idle stop, so peak live
allocations can exceed the active-child count. On the local profile the gate
stops the sandboxes a finished scenario owned, so live sandboxes track the pool. The scoped counter attributes a completion only when its
prompt carries that shard's marker; a request the harness dials without the
scenario's prompt (for example a buggy lazy create) is not attributed and stays a
documented limit.

Isolation (repeated from `deploy/README.md`): the e2e Worker render binds none
of production's resources — no Hyperdrive, R2 bucket, service binding,
production queue or production secret — and the fence rejects any. It is
reachable only through the Access-protected custom domain and refuses requests
without a valid Access assertion. There is still no per-user isolation inside
the e2e Worker.

Docker scope boundary: deploying the fake Worker needs no Docker (it is a Worker
and a Durable Object, not a container image); deploying the Cloud Agent e2e
Worker still needs Docker for its sandbox container images; running the deployed
driver needs no local Docker daemon.

The deployed profile's `auth-reject` scenario is the only deployed negative
auth proof. It does not exercise a sandbox, so it cannot show that credentials
reached the fake from inside a session.

Every shared scenario runs under both profiles from one definition; each
declares its required capabilities, so the deployed profile marks a
Docker-only flow (`sandboxFaults`/`gates`) `unsupported` rather than skipping its
assertions. Long `gate`/`hang` directives remain outside the supported deployed
profile (short streams only).

The deployed profile sends `x-skip-balance-check`, so the enrolled user needs no
funding: the deterministic fake LLM performs no billable inference, and the e2e
render disables container billing. Balance admission is not part of the deployed
e2e contract.

Honest caveat: `cold-hot` proves the warm dispatch path, not physical
container identity. The absence of hot-turn preparation events is not proof that
the same container served the turns; identity stays a local-only assertion.

The five `sandboxFaults` scenarios' deployed statements are inference, not
proof: the deployed matrix was not run for this change. The single workflow job's
`timeout-minutes: 180` is an operational ceiling, not a certified or
registry-derived bound; the scenarios mix per-turn and overall budgets, so no
whole-run total is derivable. Their `sessionSandbox` capability over HTTP reports the
persisted control-plane allocation reference, so "the same container" is
allocation-reference stability, not a live runtime observation, and the HTTP
surface cannot enumerate containers.

Cleanup and retained artifacts: under the deployed profile the shared gate owns
session teardown, so scenarios that never deleted their own sessions now release
them too. Cleanup against the e2e Worker runs first — `interruptSession` (15 s
bound) then `deleteSession` (45 s bound, newest first), each attempted
independently and bounded by an abort timeout. The 45 s delete bound is a CLIENT
budget, not proof the container was destroyed: a returned teardown can still
leave the allocation `stopping`, and the abort does not roll back a committed
retirement. The public `deleteSession` does not delete live `cli_sessions_v2`
rows, so one retained row per started session survives for the enrolled user. The
user-runnable web `cliSessionsV2.delete` flow (which targets the PRODUCTION
Worker) is the later cleanup for those rows, not a fallback for failed e2e
cleanup.

Troubleshooting:

- **Token refused with a policy diagnostic** — use an ordinary personal token;
  the auth-file rule above lists the rejected families.
- **Missing user token** — set `E2E_USER_TOKEN`, or set `E2E_AUTH_FILE` to a
  mode-600 JSON file with a `token` field; the failure names both.
- **`WORKER_URL`/`FAKE_LLM_URL`/`E2E_BACKEND_URL` must be `https://`** — the
  deployed profile refuses plain HTTP.
- **Container cold-start timeout** — `cold-hot` defaults to 240s per
  turn; a first real container boot can exceed two minutes.
- **Fake Worker `/health`** — through Access only: the `Prove the closed path`
  step of the `Cloud Agent E2E` workflow checks it with the service token.

## Gateway contract

The fake gateway serves the Kilo routes used in this harness:

- `GET /api/openrouter/models` - runtime model discovery inside sandboxed kilo.
- `POST /api/openrouter/models/validate` - Worker-side fail-fast model validation.
- `POST /api/openrouter/chat/completions` - deterministic streamed completion scenarios.

### SDK coverage boundary

`sdk-basic-chat.ts` intentionally avoids timing-sensitive assertions already
covered by focused unit or Workers-runtime fixtures: multi-root mapping
ordering and zero-DO list projection, R2 replacement races, private-path
optional fixture variants, and SSE heartbeat/comment parsing. The normal acceptance
scenario asserts that blocking `prompt()` remains intentionally unsupported;
chat admission and wake-up are tested exclusively through `promptAsync()`.

## Conversation directives

A conversation directive is embedded in the user-visible prompt as
`__fake__:<scenario>[:<arg1>[:<arg2>...]]`. The fake LLM gateway parses it
from the last user message and dispatches the matching scenario. The
source of directive truth is `test/e2e/fake-llm-core.ts`, shared by the local
Node server (`fake-llm-server.ts`) and the deployed Worker + Durable Object
(`fake-llm-worker.ts`).

| Directive | Behavior |
|---|---|
| *(no `__fake__:` directive)* | Echo the last user message after stripping kilo `<environment_details>`. |
| `slow:<n>:<ms>` | `n` content chunks `<ms>` apart, then stop + `[DONE]`. Used for pacing/timing probes. |
| `realistic:<text>` | Role delta, 3 deterministic reasoning deltas, then content deltas with whitespace separators as their own deltas, then stop + [DONE] with usage; text is capped at 4000 characters and 512 pieces to emulate a real provider stream. |
| `idle` | One empty-delta chunk, then stop + `[DONE]`. |
| `hang` | Opens the SSE stream but emits nothing and never closes. Drives abort/timeout paths. |
| `first-token:<tag>[:<completion>]` | Emits one assistant content chunk (`held-first-token`) then parks the SSE stream open, so a client frozen mid-turn never receives a finish. A later request with the same tag completes normally with `<completion>` (default `done-<tag>`); the fixture can also exercise a later request with that tag. `kilo-hang-recovery` observes the first native delta, expects `agent_unresponsive` after the freeze, and recovers with a fresh message. |
| `error-terminal:<msg>` | HTTP 400 with OpenAI-shaped error body carrying `<msg>`. Exercises nonretryable provider-error propagation through the gateway. |
| `error:<msg>` | HTTP 402 with OpenAI-shaped error body carrying `<msg>`. The non-BYOK gateway converts this to retryable HTTP 503. |
| `gate:<tag>` | Opens the SSE stream, emits no chunks, blocks until the driver calls `POST /test/release?tag=<tag>`. On release, emits `"done"` + stop + `[DONE]`. |
| `read-then-write:<tag>:<srcPath>:<destPath>:<prefix>` | Issues a real `read` for `srcPath`, then writes `prefix` plus a newline plus the cleaned read body to `destPath`, and gates until release. The prefix may contain colons; line-number wrappers and prompt context are removed from the carried body. |
| `file:write:<tag>:<path>:<contents>` | Issues a real `write` tool call for `<path>` with `<contents>` (colons and newlines allowed in the contents), then answers `file-write:<path>` after the tool result. |
| `file:seed:<tag>:<path>:<bytes>:<nonce>` | Issues a real `write` of a deterministic `<bytes>`-byte seed fixture prefixed by `<nonce>` to `<path>`. The write tool argument carries the large payload; the read-back echo is where it is measured, so `large-stream` never substitutes assistant text. |
| `file:read:<tag>:<path>` | Issues a real `read` for `<path>` and answers `file-read:<path>` plus the normalized body; rejects a result that does not match the requested path, is an error, or is empty. |
| `question:<tag>:<text>` | Issues a real question tool call for `<text>`. The turn parks until `answerQuestion` resolves the question id; `toolResults.question` stays `0` while unanswered. |
| `task:<parent>:<child>` | Issues a real `task` tool call whose prompt is `gate:<child>:waiting`. After the tool result, answers `done-<parent>`. A title-model request with no tools answers immediately. |
| `background-task:<parent>:<child>` | Same as `task`, with `background: true`. HTTP 422 when the advertised `task` schema has no `background` property. |
| `cron:<tag>:<Ns>` | Issues `cron_create` with `delay` `<Ns>` and prompt `echo:fired-<tag>`. HTTP 422 when `cron_create` is not advertised. |
| `wakeup:<tag>:<Ns>` | Issues `schedule_wakeup` with the same delay and prompt. HTTP 422 when `schedule_wakeup` is not advertised. |

Unknown `__fake__:<name>` directives produce HTTP 402 with
`unknown fake scenario: <name>` — easy to spot in fake-LLM logs.
A prompt with no `__fake__:` prefix echoes instead.

### Side channels

The fake LLM server exposes four helper endpoints for driver code (not used
by kilo). Every one of them requires `Authorization: Bearer <admin token>`,
where the token is `FAKE_LLM_ADMIN_TOKEN` or, for a zero-config local stack,
the insecure development default `local-fake-llm-admin`:

- `POST /test/release?tag=<tag>` — release a parked `gate:<tag>` turn. 204
  on hit, 404 if no waiter is parked for that tag.
- `GET /test/gate-status?tag=<tag>` — returns `{ tag, engaged }` so the
  driver can poll until a gate is actually holding a stream (i.e. kilo has
  dialed the fake and the turn is blocked).
- `GET /test/waiters` — returns parked gate counts plus live hang/gate streams
  so scenarios can detect leaked fake-server waiters after a terminal turn.
- `GET /test/requests` — returns chat completion request counts so model
  preflight scenarios can prove that rejected models did not reach dispatch.
  `?scope=<token>` returns that scope's count instead of the global total (400
  for a malformed token); the token is the `__e2e_scope__:<token>` marker a
  prompt carried.

These are wrapped by `releaseGate()`, `waitForGateEngaged()`,
`fetchFakeWaiters()`, and `fetchFakeRequests()` in `client.ts`, which attach the
bearer from `fakeControlHeaders()` in the same module. The token comes from
`resolveFakeAdminToken()` in `fake-llm-admin.ts` — the same resolver the local
Node server uses — so a non-default `FAKE_LLM_ADMIN_TOKEN` reaches both ends
without further configuration. Set it when the fake is reachable beyond
localhost: the fake binds `0.0.0.0`, and the public tunnel refuses to publish
the development default. The deployed Worker requires the token as a Worker
secret; see `deploy/README.md`.

## Lifecycle scenarios

For the session-continuity contract (long-lived, recoverable chats) and the
reusable catalog of planned and existing scenarios, see
[`SESSION-CONTINUITY.md`](./SESSION-CONTINUITY.md).

| Lifecycle | What it does |
|---|---|
| `cold` | Fresh session; verify a new per-session sandbox appears and the conversation completes. |
| `hot` | Warmup with `echo:warmup`, then send the real prompt on the same session. Same container. |
| `cold-hot` | One cold turn plus `echo:hot`, `slow:3:50`, and `echo:followup` hot turns on the same session/sandbox. |
| `worktree-chat` | Creates a worktree chat through the public tRPC surface; verifies workspace/worktree identity, idempotent same-key replay, a cold echo boot, and one hot echo turn with stable allocation references. |
| `worktree-multi-chat` | Boots a root chat, lazily creates a sibling in the same worktree/sandbox, and proves: shared uncommitted file write→read→overwrite (parsed echo equals an independent writer nonce), sequential question ownership/replay/answer isolation (asked in the root while the sibling is idle), targeted interrupt of the sibling while the root holds a paced turn (root nonterminal then completing, allocation unchanged), and targeted delete of the sibling leaving the root accepting another turn. The runtime serializes streaming model turns, so it does not claim two chats streaming at one instant. |
| `hosted-workspace-contract` | Proves the complete workspace-first Cloud contract on the real Worker, Durable Objects, Docker sandbox and fake LLM: owner/current-org authorization and non-leakage, same-key replay plus changed-intent conflict for workspace and sibling creation, three roots on the one sandbox of their workspace, independent turn abort, middle-child deletion and final-root rejection, passive catalog/get/status and durable transcript reads while idle-stopped (no new provider container, no allocation, unchanged billing interval), automatic idle shutdown plus wake-on-input, a second-repository workspace on its own sandbox, and journaled `deleteWorktree` with a completed tombstone, replay and post-delete rejection. Needs `sessionSandbox` + `sandbox` + `database`; budget ~50 minutes. |
| `long-conversation` | One cold `echo:cold` turn plus twelve hot turns — nine `echo:<token>`, one paced `slow:2:50`, and a real `file:write`/`file:read` pair whose parsed echo body equals the writer nonce. Every hot turn completes with no re-preparation and a stable allocation reference. |
| `leave-and-return` | Boots, completes a boot echo turn, then leaves the session unattended; requires the allocation to disappear, then a resume turn on a distinct non-null allocation with the boot content replayed from a fresh stream. |
| `large-stream` | Stages a real file and asks the model to read it; requires a correlated completed read whose persisted output meets the byte floor, plus a paced follow-up on the same session. |
| `concurrent-chats` | Boots two independent sessions, holds one paced turn in each with proven overlapping `running`, and requires both to reach a completed terminal (or recover) on their own chat. |
| `interrupt-then-continue` | Interrupts an actively running paced turn, asserts `cloud.message.failed reason=interrupted`, then completes a follow-up on the same session. |
| `question-idle-resume` | Leaves a real `question:<tag>:<text>` unanswered; requires `toolResults.question=0`, the allocation to disappear inside the 15-minute idle window, the parked message to be terminal before the continuation, and a follow-up completing on a distinct non-null allocation (~30-minute budget). |
| `external-kill` | After a completed turn, kills the identity-matched owned container via `sandboxFaults`; requires the same session to complete a follow-up on a distinct allocation reference. The kill keeps the `-proxy`: workerd reuses it for the replacement. After a proxy kill, each later start of that container failed while the same Durable Object instance ran. |
| `kill-mid-flight` | Kills the identity-matched owned container while a parked `gate:<tag>` turn runs; requires a durable failure and a follow-up on a distinct allocation. Needs `gates` + `sandboxFaults`. |
| `wrapper-freeze-settled-reap` | Freezes only the identity-matched control-wrapper process after a completed turn; requires identity-correlated evidence — the `health_unhealthy_unresponsive` `allocation_transition` into `stopping.destroying`, a terminal `native_stop`, the heartbeat-expiry recovery start, no re-ready wrapper — plus a distinct replacement. |
| `wrapper-freeze-inflight-reap` | Freezes the identity-matched control-wrapper process while a paced turn is held; requires the held message to terminalise `runtime_unhealthy`, an identity-matched `accepted_reconciliation` and still-active route, the settled-reap stop evidence, and a distinct replacement. |
| `control-socket-recycle-boot` | Drops the identity-matched control wrapper's control socket during the first attach (`SIGUSR1`) and requires, from a cursor captured immediately before the signal, `socket_closed` (this attach connection, handshake complete) → `handshake_committed` (a new connection) → `wrapper_ready` (that connection) with the same wrapper identity. The initial turn must complete with the echo intact and exactly one prompt dispatch; a no-op signal fails. |
| `queue-while-busy` | Hold a bounded `slow:60:1000:16` turn, enqueue two echoes, and assert FIFO delivery through `cloud.message.*` events as the hold completes. |
| `queue-rapid-fire-no-gate` | Send immediate follow-ups behind `echo:first` and assert they reach their terminal FIFO state without gate coordination. |
| `queue-overflow` | Fill a cold session's pending queue while its route prepares until enqueue fails with HTTP 429 (`PENDING_QUEUE_FULL`), observe the container, then `interruptSession` and assert the queued messages are cleared. The new plane delivers while `ready`, so the fill targets the preparation window. |
| `queue-interrupt-clears` | Hold a paced turn, enqueue two, `interruptSession`, assert `cloud.message.failed` with `reason: 'interrupted'` for each. |
| `llm-error` | Return fake provider HTTP 402 with an `insufficient_quota` body, then assert a terminal `cloud.message.failed`, `interruptSession` as a no-op on the settled message, and a completed follow-up on the same session. **Fails locally**: the non-BYOK Next.js gateway converts the 402 to retryable HTTP 503, so the wrapper retries instead of settling (observed: 21 `scenario="error"` requests, no terminal within 120s). Pre-existing behavior of the unchanged `fake-llm-core.ts` error handler, not a harness assertion bug. |
| `chunked-streaming` | Stream delayed fake chunks and assert multiple downstream `message.part.delta` events survive. |
| `empty-response` | Run `idle`, assert completion, and assert no downstream `message.part.delta` is emitted. |
| `interrupt-mid-stream` | Interrupt an actively paced fake request and assert the active message is interrupted, not a queued message. |
| `unknown-model` | Use a model rejected by the fake validation route and require synchronous rejection before sandbox creation or fake chat dispatch. |
| `auth-reject` | Probes the deployed fake Worker's public auth boundary (model routes and `/test/*`) with/without valid bearers; declares `deployedHttpAuthBoundary`, so it is unsupported locally. |
| `callback-completion` | Run a cold `echo:warmup` turn, then register the callback sink and run `echo:done`. After the completed callback, verify the boot result still has its own stream-correlated assistant ID and `warmup` text, completed preparation with no failed step, and no failure. Verify the follow-up result has a different assistant ID and matches the callback text. Both results must match the callback's non-empty branch. |
| `callback-batch-followup` | Queue two turns behind a paced callback session, assert one callback for the final queued turn, then assert a later hot turn emits a fresh callback and no extra one after the batch settles. |
| `callback-interrupt` | Interrupt an active paced turn. Require the callback and message result to report `interrupted` with failure stage `interruption` and code `user_interrupt`. Verify the result's retryability and branch match the callback. |
| `worktree-multi-chat-parallel` | New-plane only (`controlPlaneV2` + `controlPlaneRuntime`). See the new-plane table above: proves two chats stream at the same instant. |
| `control-plane-callbacks` | New-plane only. See the new-plane table above: new-plane callback + persisted `cloud_agent_session_runs` report row. |
| `command` | New-plane only. See the new-plane table above: `/compact` command and a required increase in the Kilo summary count. |
| `attachment` | New-plane only, and `unsupported` until the `attachments` seeding capability exists. See the new-plane table above: attachment content must reach the model prompt. |
| `contained-credentials` | New-plane only. See the new-plane table above: clone + model + checkout read under containment, plus a raw-credential negative check. |
| `kilo-kill-recovery` | New-plane only. See the new-plane table above: `SIGKILL` Kilo after tool progress, require `agent_restarted`, recover in the same container. |
| `wrapper-kill-recovery` | New-plane only. See the new-plane table above: `SIGKILL` the new-plane wrapper, require `agent_restarted` and the old Kilo pid gone, recover in the same container. |
| `kilo-hang-recovery` | New-plane only. See the new-plane table above: `SIGSTOP` Kilo while the fake holds the first token, require a new Kilo pid, the progressed turn failing `agent_unresponsive`, the original user message once, and a fresh follow-up completing. |
| `drain-linked-child` | Control-plane `unified` start: a foreground `task` whose child parks on a gate. The completion callback must not arrive during an 8s hold, then must arrive after release. This checks the task lifecycle; the foreground tool already blocks the parent reply. The callback sink is registered through `updateSession` because `start` does not accept `callbackTarget`. Runs in the default matrix selected by `matrix.ts`. |
| `drain-background-child` | Control-plane background `task`. Requires the parent completion text while the child gate remains held, then checks that no completion callback arrives during an 8s hold. This tests drain after the parent replies. Runs in the default matrix. |
| `drain-scheduled-cron` | Control-plane `cron_create` with a 20s delay. The scheduling callback must complete well before the resume text, and the resume must still appear. Disabled in the default matrix because the control-plane permission map denies `cron_create`; `--only` still runs it. |
| `drain-scheduled-wakeup` | The scheduling callback completes before the wakeup turn. Use a registered workspace with an eligible Kilo v2 organization and set `E2E_WAKEUP_PROFILE_ID` to its shared profile. For local short wakeups, run `node scripts/prepare-kilo2-local.mjs <organization-uuid> --wakeups` from the service directory before starting the Worker. |

The `--wakeups` option sets `CLOUD_WAKEUP_ORG_IDS` to the supplied local organization UUID in the generated dev config. Use that config to start or restart the local Cloud Agent Worker. Without this opt-in, wakeups are off.

The three callback scenarios are shared definitions. Their `callbacks` capability
is provided by the profile: a host HTTP sink under local Docker, and the e2e
surface sink (`POST /__e2e/callbacks`, `GET`/`DELETE /__e2e/callbacks/:token`)
over HTTP, where the Worker self-fetches the minted URL.

### New-plane (`workspace_*`) scenarios

Every session uses the control plane (`workspace_*`). Local profiles advertise
control-plane support automatically. No enrollment flag is required.

Each scenario also requires `controlPlaneRuntime`. This capability verifies
`kilocode-control-plane-wrapper.js` in the owned container before the test
continues. HTTP profiles report `unsupported` when they cannot inspect that runtime.

| Lifecycle | What it does |
|---|---|
| `worktree-multi-chat-parallel` | Creates a root worktree chat and a sibling, proves the new plane, then dispatches a bounded `slow:60:1000:16` hold to both chats at once. Requires both turns durably `running` at the same observation, both streams correlated, both completed, and per-chat content isolation. The existing `worktree-multi-chat` cannot prove concurrent streaming. |
| `control-plane-callbacks` | Boots a `workspace_*` session, proves the new plane, registers the callback target through the internal `updateSession` endpoint (the public grouped `start` rejects `callbackTarget`), and requires one warm turn to produce both a terminal callback (`status: completed`) and a persisted `cloud_agent_session_runs` report row with `status: completed`. Needs `callbacks` + `reports`. |
| `command` | Sends a `/compact` command through `sendMessageV2` (the unified `send` accepts prompts and attachments only; after C1 that endpoint resolves the `workspace_*` session to the new plane and the DO stores a command intent). Requires the turn to complete **and** the live Kilo history summary count to increase, so a completed turn without summarization fails. |
| `attachment` | Requires the `attachments` seeding capability (no profile provides R2 write access yet, so the whole scenario is `unsupported` without it) and proves the new plane. Stages an attachment, sends it, and requires its content to appear in the fake LLM's last user prompt — the content must reach the model, not just be read from disk. |
| `contained-credentials` | Requires mandatory `credentialContainment`. Proves the new plane, requires clone + model + a real checkout read to complete, and proves the negative: no raw SCM credential marker in the container environment and no credential in the git remote. The harness cannot observe the credential lookup itself; a failed negative check is the signal that containment did not apply. |
| `kilo-kill-recovery` | Holds a turn with `write-then-gate` (a real write tool call, so the turn made progress), then `SIGKILL`s the captured `kilo serve` process. Requires the held message to fail with `agent_restarted` (not be resubmitted) and a follow-up to complete in the same container. |
| `wrapper-kill-recovery` | Same tool-progress hold, then `SIGKILL`s the captured new-plane control wrapper. Requires `agent_restarted`, proves the old Kilo pid is gone, and requires a follow-up to complete in the same container. |
| `kilo-hang-recovery` | `SIGSTOP`s Kilo while the fake LLM holds the first token (`first-token:<tag>`). Waits for a correlated native assistant delta before freezing. Requires a new Kilo pid, the progressed turn failing `agent_unresponsive`, and a fresh follow-up completing in the same allocation. The original user message must appear exactly once in Kilo history (text parts == 1). Pre-progress retry remains a separate wrapper regression contract. |

Capabilities: all eight need `controlPlaneV2` + `controlPlaneRuntime`; the three
process faults add `sandboxFaults`; callback/report adds `callbacks` + `reports`
(Postgres `DATABASE_URL`); attachment adds `attachments`; containment adds
`credentialContainment`. `controlPlaneRuntime`, `sandboxFaults`, and `reports` are
local-only, so these scenarios are `unsupported` on the HTTP/deployed profiles.

Honest limits, recorded because C1 and B8 are not done:

- `control-plane-callbacks` also needs a `tryUpdate`/callback-target path on the
  V2 Session DO and routing to it; both are part of the cutover.
- The report check reads the persisted `cloud_agent_session_runs` row (what the
  queue consumer stored), not the worker-log `session_message_committed` line: a
  report the consumer dropped as schema-invalid leaves no row and fails the
  scenario.
- The three process faults assert the wrapper-submission contract. B8 owns that
  work, so they fail with the missing behaviour until B8 and C1 land; until then
  only the fault helpers (`signalKiloServerProcess`, the wrapper matcher, the
  `first-token` directive) are exercised by unit tests.
- The B8 real-Kilo check established that a repeated `prompt_async` with the
  same `messageID` appends a second copy of the text parts. No scenario relies on
  idempotent resubmission; the hang scenario depends on the wrapper's own
  restart-resubmission, not on the harness replaying a message id.


#### Preview HTTP (hostname dispatch)

Preview is host-based now, not path-based: the browser reaches a dev server at
`http://p<port>-<workspace-uuid-hex>.<suffix>/` and the Worker matches the
request URL's hostname against the configured suffix before any route, then
dispatches to the owned container's loopback port. The
entry is `/.kilo-preview/enter?ticket=<jwt>`; the Worker exchanges that
short-lived entry ticket for a host-bound session cookie it signs itself, so the
harness never mints or holds a session token (it only mints the 60 s entry
ticket with the local `NEXTAUTH_SECRET`).

Required environment: `services/cloud-agent-next/.dev.vars` (or the dev env) sets
`PREVIEW_HOST_SUFFIX=localhost`. Unset/empty disables preview dispatch, and the
scenario fails immediately with a message naming this variable. The web app needs
no preview setting: it learns availability from the Worker and opens
`<worker>/preview/open?ticket=<jwt>`, which the Worker redirects to the preview host.

Run from the repository root with a running local stack:

```bash
WORKER_URL=http://localhost:<8794+offset> FAKE_LLM_URL=http://localhost:<8811+offset> \
  tsx services/cloud-agent-next/test/e2e/run.ts preview-http _
```

What it proves (each observation is recorded in the result message):

- Dispatch is on: a preview host with no ticket answers `401` with the route's
  fixed text (the precondition probe).
- Entry `303` to `/` with no ticket in the `Location`; `Set-Cookie: kilo_preview`
  is `HttpOnly` and not `Secure` over http.
- A follow-up `GET /` with that cookie serves the fixture; `/app.js` imports
  `/lib.js`; the fixture is an ES-module chain.
- `POST /submit` with `Origin: http://<preview host>` echoes the body and the app
  never receives `kilo_preview`; a foreign Origin and `Origin: null` get `403`.
- `/redirect-me` keeps its relative `/login`; `/abs` is rewritten to an absolute
  URL on the preview origin.
- `Set-Cookie: app=1` round-trips without `Domain`/`Secure`, and an app cookie
  echo shows `kilo_preview` was dropped.
- `GET /health` on the normal worker host (no preview `Host`) still returns the
  worker JSON, so preview dispatch does not shadow worker routes.
- A reserved provider port (`3000` for `cloudflare`, derived from
  `isReservedPreviewPort`) is refused `403` before any upstream fetch; a closed
  port is `502`; both well under 5 s.
- The session's own `kilo serve` port (read from the owned container) is reachable
  on loopback, and Kilo itself answers `401` because the wrapper starts it with a
  per-process `KILO_SERVER_PASSWORD`; the body is not the preview route's own 401.
- A chunked response delivers its first chunk to the client before a later
  `/release` request lets the origin finish.
- A >2 MiB streamed response arrives with the expected size and SHA-256; a >1 MiB
  request body arrives with the expected byte count and hash.
- WebSocket: a legitimate `Origin` gets `101`, the offered subprotocol is echoed,
  and text + binary frames echo before a clean close; foreign, `null`, and
  missing `Origin` upgrades get `403` without reaching the fixture.
- Negative tickets (wrong audience, tampered, expired) and a ticket for another
  session/label are `401` on the entry; the entry ticket used as a cookie is
  `401` on a proxied path.

What it does **not** prove:

- Hosted providers (`cloudflare`, `cloudflare-containers`, `vercel`) are never
  exercised; only the local Docker sandbox and the local Worker are.
- Real hosted preview domains and production cookie scoping are not covered (the
  local stack uses `*.localhost`, so the preview host and the worker host share
  one registrable site rather than being independent).
- Sleep/no-wake and lease behaviour are not covered here; preview is a
  request-path behaviour and this scenario never lets a sandbox idle out.


### e2e surface auth (HTTP profiles)

The `/__e2e/*` surface is mounted only on the e2e entrypoint. Every route needs
**both** the e2e-scoped `INTERNAL_API_SECRET`, presented as `x-internal-api-key`
and compared in constant time, and a valid Kilo JWT. The secret gate runs first,
so an absent or wrong secret is rejected before JWT verification and before any
Hyperdrive dereference.

`POST /__e2e/callbacks/:token` is the single exemption from both gates: callback
delivery sends no Kilo credential, so ingest authenticates with its unguessable
path token. Mint (`POST /__e2e/callbacks`), read/delete (`GET`/`DELETE
/__e2e/callbacks/:token`) and any extra or trailing path segment stay behind both
gates.

Callback URLs use the lowercase UUIDv4 format emitted by `crypto.randomUUID()`.
Delivery records belong to an active minted token, with the sink's one-hour
lifetime and per-token record cap. Owner-authenticated reads preserve arrival
order; deletion completes the token's lifecycle.

Security consequence, recorded honestly. Holding the e2e secret with no JWT lets
a caller replace any sandbox's wrapper credential by id
(`POST /internal/sandbox-control/seed` is secret-only and unowned) and disrupt
another user's running sandbox in the e2e Worker's namespace:
`SandboxControl.setWrapperCredentialHash` overwrites the credential hash and
destroys the runtime, readiness and heartbeat state. With a valid JWT plus the
secret, isolation is still partial: session lookups are keyed
`${JWT userId}:${sessionId}`, so user A cannot reach user B's session Durable
Object by naming B's session, and `updateSession` only rewrites callback metadata
inside the selected DO. `cleanupSession` is the exception: it deletes session
resources without the `requireCurrentSessionAccess` check the public
`deleteSession` applies, so the secret plus any valid JWT can trigger cleanup of
an **unowned** session id; seed remains the only no-JWT path.
`E2E_INTERNAL_API_SECRET` must differ from production's value — an operator
requirement the scripts cannot prove.

### API dimension

The harness exercises both tRPC surfaces. Pass `--api=legacy` to drive the
`prepareSession` + `initiateFromKilocodeSessionV2` + `sendMessageV2`
procedures (what the web UI uses today); the default `--api=unified` uses
the newer `start` / `send` procedures. `prepareSession` requires
`INTERNAL_API_SECRET`: the driver reads it from `.dev.vars` for the Docker
profile and from the resolved e2e secret for the deployed and local-HTTP
profiles, and it always POSTs `/trpc/prepareSession`. The e2e surface has no
prepare adapter; scenarios that pin the legacy flow (the callback scenarios)
select it themselves.

## Troubleshooting

- **Known CLI 7.4.20 stall during snapshot initialization** — Local real-model
  multichat runs have stopped receiving native HTTP responses and global event
  heartbeats after snapshot initialization began, while the Kilo process remained
  alive. Captured container memory was about 1 GB with zero OOM events. The wrapper
  correctly reports `feed_stale` and retires the shared runtime as `kilo_unhealthy`,
  which can fail sibling turns. The underlying native cause is not established;
  snapshot activity is a correlation, not a proven cause. This remains a known
  limitation: keep snapshots and health deadlines unchanged, preserve failed-run
  evidence, and distinguish failed cases from downstream checks that were not run.
- **`Must provide either githubRepo or gitUrl`** — The driver defaults to
  a public HTTPS repo. Override with `E2E_GIT_URL=...` if your network
  blocks GitHub or you prefer a different test repo.
- **`NEXTAUTH_SECRET` not set** — Copy `.dev.vars.example` → `.dev.vars`
  and fill in the local secret (same value used by `apps/web`).
- **`POSTGRES_URL not configured`** — Set root `.env.local` `POSTGRES_URL`,
  or export `DATABASE_URL` to override the database URL for this harness.
- **Sandbox calls out to a real provider** — the session model must be
  `kilo/fake-deterministic`, Next.js must have `FAKE_LLM_URL` set (from
  `pnpm dev:env`), and the `fake-llm` service must be running
  (`pnpm dev:status`). Tail the fake's log (`tail -f dev/logs/fake-llm.log`)
  to confirm kilo is hitting it through the gateway.
- **`waitForGateEngaged` timed out** — kilo never reached the fake LLM. Most
  common cause: the session used a real model, `FAKE_LLM_URL` is missing from
  Next.js, or the fake service is not running. Confirm with
  `curl -s -H "Authorization: Bearer ${FAKE_LLM_ADMIN_TOKEN:-local-fake-llm-admin}" $FAKE_LLM_URL/test/requests`
  (expect a rising `chatCompletions` count as kilo dials the fake) and
  `tail -f dev/logs/fake-llm.log` — a
  stream that stays empty while a turn is "preparing" means the wrapper
  never started, not a fake-LLM problem. A 401 here means the token in your
  shell differs from the one the fake was started with.
- **`/test/*` side channels return 401** — the driver and the fake disagree on
  `FAKE_LLM_ADMIN_TOKEN`. Both read `resolveFakeAdminToken()`; restart the fake
  after changing the variable so the running process and the driver match.
- **`Worker "git-token-service-dev" not found` in `cloud-agent-next.log`** —
  the `GIT_TOKEN_SERVICE` service binding could not resolve. The Worker log
  shows the failure as `Failed to issue Kilo session capability` and the turn
  terminates immediately with `cloud.message.failed`. Cause: the
  `cloudflare-git-token-service` dev process is up on its port but stale and
  not heartbeating into the shared dev-registry (check
  `.wrangler/dev-registry/` for a missing `git-token-service-dev` entry). Fix:
  `pnpm dev:restart cloudflare-git-token-service`, then confirm the entry
  reappears. The fake LLM is irrelevant here — kilo never gets far enough to
  dial it.
- **Matrix fails with `preparing×N` and no terminal** — Correlate the failed
  message with Worker and wrapper logs before classifying the cause. Container
  startup failures happen before wrapper bootstrap; a `post-bootstrap kilo
  session lookup begin` without an end identifies a later native lookup stall.
  Matrix cleanup interrupts its tracked sessions before stopping exclusively
  owned sandboxes. For older runs or an interrupted driver, cancel only the
  recorded run-owned sessions before any owned-family teardown: killing a
  container alone leaves queued work able to recreate it after a Worker restart.
  Preserve the failed result and rerun the scenario in isolation; a successful
  retry does not erase the original failure.
- **`releaseGate` returned 404** — the gate already went away, usually
  because the wrapper's request was aborted (e.g. by an `interruptSession`).
  Queue-interrupt-clears tolerates this; other scenarios treat it as an
  error.
