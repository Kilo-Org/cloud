# BYOC (Bring Your Own Cloud) Architecture for Cloud Agent Next

**Author:** Kilo Agent
**Date:** August 2026
**Status:** Historical / superseded research — retained for design context only. The call-home control plane has since shipped and BYOC is implemented for AWS EC2.
**Target Service:** `services/cloud-agent-next`
**Canonical specs:** `services/cloud-agent-next/docs/control-plane.md`, `services/cloud-agent-next/docs/aws-byoc.md`, and `services/cloud-agent-next/docs/runtime-rollout.md`

---

## 1. Executive Summary

BYOC for `cloud-agent-next` is not a family of per-vendor sandbox adapters talking inbound HTTP to a wrapper. That model was retired.

The shipped call-home control plane is:

- one owner-scoped logical sandbox;
- one `SandboxControl` Durable Object;
- one wrapper process and one shared Kilo backend;
- one outbound WebSocket from the wrapper to `SandboxControl`;
- many concurrent Cloud Agent sessions on that sandbox;
- provider adapters that only create, observe, stop, extend a lease, and fetch logs.

The production Durable Object is `SandboxControlV2`, exported as `SandboxControl`, behind the `ProviderAdapter` boundary in `src/sandbox-control/provider.ts`. Adapters are constructed by `createProviderAdapter` in `src/control-plane/sandbox/provider-adapters.ts`. `AgentSandbox` and `AgentSandboxLifecycle` no longer exist.

The original research proposed customer Vercel as the first keyed BYOC provider. That proposal is superseded: Vercel compute is a retired, legacy-decode-only provider (`PROVIDER_DESCRIPTORS.vercel.retired`, `createRetiredProviderAdapter`). The active BYOC provider is AWS EC2, implemented under `src/byoc/` with lifecycle in `src/sandbox-control/aws-ec2-lifecycle.ts` and documented in `services/cloud-agent-next/docs/aws-byoc.md`.

BYOC is a choice of **who pays for and where the physical instance runs**. Each provider speaks the same call-home protocol and differs only in the provider operations and whether a stopped instance is resumable.

**Do not** take ComputeSDK as a runtime dependency. That verdict is unchanged.

---

## 2. What changed since the first draft

The first draft of this document (early August 2026) treated `sticky-slider`'s Vercel work as a realized multi-backend prototype: thin REST clients, pre-baked snapshots, and `VercelWrapperTransport` (file write → `curl` → file read) because Workers cannot open TCP into a Vercel microVM.

That prototype proved two useful things and one thing we should not copy:

| Keep | Drop |
|---|---|
| Worker-native `fetch` REST clients, no Node SDKs | File-hop as a control transport |
| Pre-baked snapshots / templates with Bun + wrapper + CLI | Per-session `AgentSandbox` as the BYOC seam |
| Two-phase create intents and stop tombstones | Inbound wrapper HTTP / PTY as the control path |
| Encrypted customer credentials | `wrapperRunId` / generation fences as session identity |

`sticky-slider` then replaced the control path. Those decisions are now shipped and documented in `services/cloud-agent-next/docs/control-plane.md`:

- The call-home control plane, provider adapter boundary, and validations in this research are implemented.
- Outbound WSS hello, status, drop, and reconnect against `SandboxControl` are proven.
- Protocol schemas, opaque sandbox credentials, hibernating sockets, hello-replace, physical lifecycle, session integration, idle stop, and the provider adapter exist.
- There is no transport migration or file-hop compatibility path. Dual transport is forbidden.

The rest of this document describes the target architecture at the time of writing; superseded recommendations are marked below.

---

## 3. Target architecture

This is the eventual shared-sandbox target. The superseded Vercel Stage 1
proposal created one `SandboxControl` and sandbox per session.

```text
                         Cloudflare

   browser A ── WS ──► Session A DO ─┐
   browser B ── WS ──► Session B DO ─┼─ typed DO RPC ─► SandboxControl DO
   browser C ── WS ──► Session C DO ─┘                      ║
                                                             ║ one outbound WS
                                                             ║
                                                      wrapper control plane
                                                             │
                                                  one shared Kilo backend
                                                             │
                                            directory A / B / C + Kilo sessions
```

### 3.1 Ownership

| Owner | Owns | Does not own |
|---|---|---|
| **Session DO** (`sessionId`) | Auth, chat, messages, idempotency, client streams, per-message no-progress deadline | Wrapper socket, provider API, physical health, idle stop |
| **`SandboxControl` DO** (`sandboxId`) | Physical start/observe/stop, credential, the one wrapper socket, heartbeats, capacity, idle shutdown, session routing, every sandbox-lifetime deadline | Prompts, chat history, message terminalization |
| **Wrapper** | One Kilo backend, global event feed, explicit directory + `kiloSessionId` on every call, reconnect | User authorization, Cloud message queues |
| **Provider adapter** | `create`, `observe`, `stop`, `ensureLeaseAtLeast`, `logs`, plus a `resumable` bit | States, deadlines, intents, tombstones, timeout semantics |

Rule: Session DOs decide what should happen. `SandboxControl` decides how to reach and operate the sandbox.

### 3.2 Provider boundary

Providers have incompatible native timeout models. One sleeps a container; another gives a total duration and destroys the machine. Neither model may appear in the state machine.

A provider adapter supplies exactly five operations:

| Operation | Contract |
|---|---|
| `create(intent)` | Start an instance for a durable intent that already exists. May return an instance id, or report unresolved. |
| `observe(ref)` | Report `active`, `terminal`, or **`unknown`**. A boolean is not sufficient. |
| `stop(ref)` | Attempt a stop; report terminal or retryable. |
| `ensureLeaseAtLeast(ms)` | Guarantee at least `ms` of remaining provider lifetime. How (activity ping vs duration extend) is private to the adapter. |
| `logs(ref)` | Best-effort diagnostics for a failing instance. |

One capability bit: whether a stopped instance is **resumable**. Durable records carry an opaque `providerRef` that only the adapter parses.

The create intent is persisted **before** the create call. The instance reference is cleared only **after** the provider confirms terminal. Those two asymmetries are the anti-leak guarantee, and they live in `SandboxControl`, not in each adapter.

### 3.3 Network

The wrapper WebSocket is the only interactive network path between the sandbox and the Cloud control plane:

```text
GET /sandbox-control/{sandboxId}
Upgrade: websocket
Authorization: Bearer <opaque sandbox credential>
```

Bulk artifacts (snapshots, attachments, logs) may use scoped HTTP object-storage URLs. They are data transfer, not a second control transport.

This is the property BYOC actually needs:

- Cloudflare Workers never open inbound TCP/HTTP into the customer's compute.
- Customer VPCs never open inbound ports. The wrapper dials out on 443.
- Interactive PTY, if added later, is typed binary frames on the same socket (or a second socket only if measurement demands it). It is not a public wrapper port.

### 3.4 Identity

Durable: `sandboxId` (logical, survives physical replacement), `sessionId`, `kiloSessionId`, `messageId`, `providerInstanceId` (internal to `SandboxControl`).

Removed: `wrapperId`, `wrapperRunId`, `wrapperGeneration`, `wrapperConnectionId`, transport-mode flags.

The sandbox credential is an opaque 256-bit capability for one logical sandbox's wrapper connection. It is not a Kilo JWT or a per-session dispatch ticket. Physical replacement rotates it.

### 3.5 Sharing model

One sandbox never mixes owners. All sessions in a sandbox use the same Kilo credentials. Session-varying repository, tool, and workspace inputs are passed explicitly or stored under that session's directory, never installed by mutating shared `process.env`.

This is the VS Code extension model (one `kilo serve`, many worktrees) with Cloud-side owner and authorization boundaries. Resource contention in one Kilo process is a measured risk, not a reason to start with per-session processes.

---

## 4. What the first draft got right

These still hold.

**Control plane vs compute plane.** Cloudflare Worker + Durable Objects own auth, transcripts, event ordering, billing, and UI streaming. Customer compute owns checkout, tools, compilers, tests, and the local Kilo runtime.

**Outbound ingest / call-home is the enterprise requirement.** Zero inbound firewall openings in the customer VPC.

**Do not use ComputeSDK as a runtime dependency.** It models sandboxes as ephemeral command runners, imports Node built-ins that fail in Workers, has no PTY or durable lifecycle, and would fight `kilocode-wrapper.js` with a second daemon. Use it only as a catalog of vendor REST endpoints and auth header names.

**Encrypted customer credentials.** Provider keys are stored encrypted and
decrypted only by the control-plane worker that needs them. Credentials are
never logged.

**Thin native REST clients.** When a provider needs a control API (create/stop/extend), implement it with Web `fetch` in the Worker. Do not pull vendor Node SDKs into the isolate.

**Standardized image / snapshot.** Publish `ghcr.io/kilocode/agent-sandbox` and pre-baked templates so every provider boots the same wrapper. The wrapper always calls home; the image does not grow a per-provider control server.

---

## 5. What the first draft got wrong

| First draft | Target |
|---|---|
| Phase 1 = `E2BAgentSandbox` implementing `AgentSandbox` (`ensureWrapper`, HTTP RPC, PTY) | Phase 1 = finish `SandboxControl`. A provider is the five operations in §3.2. |
| Copy `VercelWrapperTransport` file-hop for providers without inbound TCP | There is no file-hop, dual transport, or inbound wrapper HTTP. |
| One Cloud session → one VM as the universal target | One owner sandbox → many chats is the eventual density model. |
| Enterprise runner (`kilocode-runner`) is Phase 2 architecture | Same protocol as other providers. The runner is a provider that the customer operates. |
| `CloudAgentSession` DO remains the coordinator of compute | Session DO owns the chat. `SandboxControl` owns compute. |
| Interactive PTY is a native provider feature required for MVP | Terminal is explicitly out of v1. Add later as typed frames on the call-home socket. |
| Implementation effort estimated in "adapter weeks" against today's protocol | Calendar is gated on the call-home slices, then a thin adapter. |

`AgentSandbox` / `AgentSandboxLifecycle` were the pre-ship Cloudflare/Vercel seam and have since been removed. They were never the BYOC extension point. The production seam is `ProviderAdapter` in `src/sandbox-control/provider.ts`.

---

## 6. BYOC deployment models (revised)

The four customer-facing models are unchanged. The implementation of each is now "adapter + call-home", not "new control plane".

### 6.1 Keyed cloud microVMs (E2B / Modal / Vercel)

User pastes an API key. `SandboxControl` calls the vendor REST API, injects the opaque sandbox credential and call-home URL, boots from the pre-baked template. Wrapper dials `/sandbox-control/{sandboxId}`.

- Lowest setup friction.
- Fast cold start (sub-second to a few seconds).
- Compute is still on the vendor's SaaS, not in the customer's VPC.
- This research originally proposed Vercel as the first **customer-keyed** provider. Vercel compute is now retired and legacy-decode-only: `PROVIDER_DESCRIPTORS.vercel.retired` is true and `createProviderAdapter` returns `createRetiredProviderAdapter('vercel')`. The active BYOC provider is AWS EC2; see `services/cloud-agent-next/docs/aws-byoc.md`.

### 6.2 Major-cloud serverless containers (ECS / ACA / Cloud Run)

Customer provides IAM. Worker starts a task from `ghcr.io/kilocode/agent-sandbox`. Wrapper still dials out.

- Satisfies "run in our AWS/GCP/Azure account".
- Cold starts are worse (especially ECS Fargate).
- The first draft's "inbound HTTP RPC needs a public IP or reverse tunnel" problem **disappears**. Call-home removed that requirement.

### 6.3 Self-hosted Docker host

A small daemon next to `docker.sock` accepts create/stop from… nowhere inbound. Either:

- the daemon is itself a `kilocode-runner` that already has an outbound socket, and it starts sibling containers; or
- we do not support raw Docker daemon exposure.

Do not expose Docker over the internet. The Roomote local-Docker pattern is only acceptable behind the outbound runner.

### 6.4 Enterprise outbound runner (`kilocode-runner`)

Customer installs a Helm chart / binary. The runner maintains an outbound connection to Kilocode Cloud, receives create intents, starts pods, injects the sandbox credential, and lets each wrapper open its own call-home WebSocket (or brokers that socket).

- 100% data/compute sovereignty, zero inbound ports, private LLMs.
- This is not a second protocol. It is a provider whose `create`/`observe`/`stop` happen inside the customer's cluster instead of via a public SaaS API.
- Higher customer DevOps cost; implement after keyed microVMs, not instead of `SandboxControl`.

---

## 7. Comparison

| Criteria | Keyed microVMs | Cloud serverless | Docker host via runner | Enterprise runner |
|---|---|---|---|---|
| Audience | Pro users, startups | Mid-market cloud orgs | Homelabs | Regulated enterprises |
| Setup | Paste API key | IAM / VPC | Helm or daemon + Docker | Helm |
| Cold start | Sub-second–2s | 1s–30s | 1s–3s | 2s–5s warm |
| Inbound firewall | None | **None** (call-home) | None (via runner) | None |
| Data sovereignty | Vendor SaaS | Customer cloud account | Local machine | Customer VPC / on-prem |
| PTY in v1 | Out of scope for all | Out of scope | Out of scope | Out of scope |
| Adapter size once call-home exists | Small REST client | Small REST / IAM client | Runner process | Runner process |
| Depends on | `SandboxControl` shipping | Same | Same + runner | Same + runner |

---

## 8. Recommended plan

### Stage 0 — Call-home control plane (shipped)

This was the required base and has shipped:

1. `SandboxControlV2`, exported as `SandboxControl`, owns physical lifecycle,
   `providerRef`, attached-session routes, deadlines, status projection, and transition log.
2. Shared wrapper call-home client and one `kilo serve` across directories.
3. Session DO integration, idle stop/replacement/lazy restore, and the `ProviderAdapter`
   boundary in `src/sandbox-control/provider.ts`, with adapters built by
   `createProviderAdapter` in `src/control-plane/sandbox/provider-adapters.ts`.

Kilo-side `submitOrGet` / live `importOrGetSession` live in kilo-cli and are out of this repo. Do not fake them in the wrapper.

The current control-plane contract is `services/cloud-agent-next/docs/control-plane.md`.

### Stage 1 — First keyed BYOC provider (superseded: Vercel retired, AWS EC2 shipped)

The original plan proposed customer Vercel as the first keyed BYOC provider. That is superseded. Vercel compute is retired and legacy-decode-only: `PROVIDER_DESCRIPTORS.vercel.retired` is true, `createProviderAdapter` returns `createRetiredProviderAdapter('vercel')`, and `VercelSnapshotBuild` is only an export-only no-op tombstone in `src/legacy-runtime-tombstones.ts`, retained until a `deleted_classes` migration.

The active BYOC provider is AWS EC2:

1. Provider and setup code live under `src/byoc/` (`aws-ec2-provider.ts`, `aws-ec2-setup.ts`, `aws-ec2-stack.ts`, and related modules).
2. Lifecycle lives in `src/sandbox-control/aws-ec2-lifecycle.ts`.
3. `createProviderAdapter` constructs the EC2 adapter through `createByocAwsEc2ProviderAdapter`, and `SandboxControl` does not grow a provider-specific state machine.
4. Wrapper only calls home. No public wrapper port.
5. The canonical setup and behavior reference is `services/cloud-agent-next/docs/aws-byoc.md`.

E2B/Modal remain possible future adapters with the same `ProviderAdapter` shape; they are not implemented.

### Stage 2 — Enterprise runner

The original plan proposed an enterprise runner as a later stage. It is not implemented. Its intended shape was the same operations, executed by a customer-deployed runner instead of a SaaS API.

1. Runner registers, authenticates, receives create intents over its outbound connection.
2. Starts a pod/container from the standard image, injects sandbox credential + call-home URL.
3. Wrapper opens `/sandbox-control/{sandboxId}` as in Stage 1.
4. Optional: runner brokers the socket if the pod cannot reach Kilocode directly (air-gap with an HTTP proxy is enough; a second custom protocol is not).

### Explicitly not in the plan

- ComputeSDK as a dependency.
- File-hop or inbound wrapper HTTP for any new provider.
- Per-session VMs as the eventual default across all BYOC providers. The
  superseded Vercel Stage 1 proposal used them as a bounded MVP exception.
- PTY multiplexing in the first BYOC slice.
- Automatic multi-sandbox scheduling under load.
- Owner-scoped leak sweep (`listForOwner`) until a provider exposes it cheaply; residual leaks stay manual.

---

## 9. Files for BYOC (historical Vercel plan vs. shipped AWS EC2)

The original Stage 1 list targeted customer Vercel and is superseded. Vercel compute is retired and legacy-decode-only, and `VercelSnapshotBuild` is the export-only no-op tombstone in `services/cloud-agent-next/src/legacy-runtime-tombstones.ts`, kept until a `deleted_classes` migration. `src/persistence/VercelSnapshotBuild.ts` no longer exists.

Shipped AWS EC2 BYOC paths:

- `services/cloud-agent-next/src/byoc/` — AWS EC2 provider, setup, stack, credential, and owner modules.
- `services/cloud-agent-next/src/sandbox-control/aws-ec2-lifecycle.ts` — AWS EC2 lifecycle behind the provider boundary.
- `services/cloud-agent-next/src/control-plane/sandbox/provider-adapters.ts` — `createProviderAdapter` constructs the AWS EC2 adapter.
- `services/cloud-agent-next/docs/aws-byoc.md` and `services/cloud-agent-next/docs/control-plane.md` — canonical design and acceptance specs.

Do **not** add `src/agent-sandbox/e2b/e2b-agent-sandbox.ts`. Do **not** add a second Vercel client.

---

## 10. Residual risks specific to BYOC

| Risk | Treatment |
|---|---|
| Building E2B against the old `AgentSandbox` seam | The seam has been deleted. Use `ProviderAdapter` in `src/sandbox-control/provider.ts` and construct it in `createProviderAdapter`. |
| Customer key used to create instances we then lose track of | Create intent before create call; `observe` is three-valued; `unknown` pages a human. Owner sweep is later. |
| Sharing one Kilo across an org's chats | Owner boundary is mandatory. Measure crash blast radius before promising density. |
| Provider `observe` that only has running/not-running | Refuse that adapter until it can return `unknown`. A failed lookup must not become `stopped`. |
| Snapshot/template drift per vendor | One wrapper contract (call-home URL + credential + loopback-only listen). Vendor images only differ in how they boot. |
| Retired Vercel provider is mistaken for an active BYOC path | Vercel is legacy-decode-only (`PROVIDER_DESCRIPTORS.vercel.retired`, `createRetiredProviderAdapter`). Active BYOC is AWS EC2 under `src/byoc/` and `src/sandbox-control/aws-ec2-lifecycle.ts`. |
| Credential in snapshot or logs | Inject at instance create, never bake into the template. Header-only on the WebSocket. |

---

## 11. Success criteria for BYOC

The control-plane criteria are in `services/cloud-agent-next/docs/control-plane.md`. The shipped AWS EC2 BYOC criteria are in `services/cloud-agent-next/docs/aws-byoc.md`:

- AWS EC2 is the active BYOC provider, configured under `src/byoc/` with lifecycle in `src/sandbox-control/aws-ec2-lifecycle.ts`;
- the provider integrates through `ProviderAdapter` and `createProviderAdapter`, with no provider-specific state machine in `SandboxControl`;
- sandboxes only call home, with no inbound ports opened in the customer VPC;
- idle stop, replacement, and retained-disk handling work without vendor-specific timeout branches in the state machine;
- Vercel and `VercelSnapshotBuild` remain retired tombstones and are not treated as active production contracts;
- a future provider or enterprise runner can be described as "the same adapter, different `create` implementation" without a new protocol.
