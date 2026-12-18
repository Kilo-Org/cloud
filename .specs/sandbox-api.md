# Sandbox & Chat API

## Role of This Document

This spec defines the user-visible contract of the Cloud Agent sandbox and chat
API (`/v1`): workspaces that exist before any chat, the compute they run on, the
chats attached to them, and the errors and idempotency guarantees a caller can
rely on. It also identifies the services and storage that enforce quota and
idempotency.

## Status

Draft -- created 2026-12-08. The workspace-first foundation (workspace
registration, placement persistence, zero-chat lifecycle, and support for quota
and idempotency) is implemented first. The public HTTP surface and the
TypeScript SDK follow in later changes. Rules marked "Not Yet Implemented" are
intended behavior that the current codebase does not enforce yet.

## Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD",
"SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this
document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174]
when, and only when, they appear in all capitals, as shown here.

## Definitions

- **Workspace**: one sandbox and the files it holds. A workspace is the unit of
  compute and ownership. It can exist with zero chats.
- **Chat**: one conversation attached to a workspace. Sibling chats of one
  workspace share its sandbox; a chat never shares another workspace's sandbox.
- **Workspace version** is the immutable value in `cloud_agent_worktrees.version`.
  Version 1 is a legacy chat-owned workspace. Version 2 is a sandbox created
  before its first chat through this API.
- **Workspace mode**: what the workspace starts from: `blank` (no repository),
  `repository` (one or more repositories), or `environment` (a saved repository
  environment).
- **Payer**: the account whose compute and usage the workspace bills:
  a user or an organization.
- **Sandbox provider**: the compute backend. Public values are `aws-ec2` and
  `kilo-managed`. A read can also report the retired `vercel` provider for a
  workspace created before Vercel compute retired.
- **Provider binding**: the exact internal provider record, including whether
  the compute is platform-managed or customer-owned (BYOC) and which credential
  or connection it uses.
- **Idle timeout**: the period without activity after which compute stops. It is
  independent of transcript retention.

## Overview

A caller can create a workspace with no chat, inspect it, run work in it, and
later attach chats. Deleting a chat never deletes a version 2 workspace.
The caller must delete that workspace explicitly. Version 1 workspaces keep
the existing Cloud Agent lifecycle, including deletion with the last chat.

## Rules

### Ownership and identity

1. A workspace MUST be owned by exactly one user in exactly one scope: personal
   or one organization. A caller MUST be the owner in that exact scope to read
   or change the workspace. Membership of the same organization MUST NOT grant
   access to another member's workspace.
2. A workspace MUST have one stable identifier. The identifier of a workspace
   created before its first chat MUST NOT change when that chat is attached or
   deleted.
3. A sandbox MUST serve exactly one workspace. A sandbox MUST NOT be shared by
   two workspaces, and a workspace MUST NOT be rebound to a different sandbox
   after its first placement.
4. A caller MUST NOT be able to discover another owner's workspace: a
   cross-owner or cross-scope read MUST answer not found.
5. The first chat attached to a version 2 workspace MUST use the workspace's
   reserved canonical identifier, so the workspace keeps one identity and one
   authority record across chat deletion.

### Workspace modes and placement

1. `POST /v1/sandboxes` MUST accept `blank`, `repository`, and `environment`
   workspaces. Repository and environment workspaces MUST validate the selected
   repositories or environment against the owner and scope before creating
   anything.
2. A blank workspace MUST start with zero chats and MUST NOT require a
   repository or an environment.
3. PostgreSQL `cloud_agent_worktrees` MUST own the workspace ID, user and
   organization scope, runtime locations, repository checkout fields, and
   deletion lifecycle. Creation MUST first insert a version 2 row with the
   initial runtime location. SandboxControl MUST then adopt that registered
   workspace. Deletion MUST preserve the version on the tombstone.
4. SandboxControl Durable Object SQLite `workspace_spec` MUST be the sole
   owner of sandbox configuration and metadata, including `mode`,
   `providerBinding`, `allocation`, `origin`, `idleTimeoutMs`, `label`,
   `environmentId`, and `profileId`. These values MUST NOT come from a chat
   after creation. The payer follows the registered workspace scope.
5. A version 2 workspace MUST remain readable and resumable while it has zero
   chats.
6. A registration retry MUST match the initial runtime location, normalized
   repository URL, and working branch. Registration MUST accept a repository
   URL before a working branch exists. Registration MUST NOT record a working
   branch without a repository URL or when the branch matches the base branch.
   A stack parent MUST reference the same canonical repository as the child.

### Credentials and scopes

1. A caller MUST authenticate with a UTS credential — either an interactive
   access token carrying one `/v1` scope or an immutable PAT carrying one or
   more PAT-eligible scopes — that includes at least one of the route's allowed
   `/v1` scopes: `sandboxes.v1.read`, `sandboxes.v1.use`, or
   `sandboxes.v1.config`. Every PAT binds one immutable context (`personal` or
   one organization); an organization-bound PAT defaults its bound organization
   when `X-KiloCode-OrganizationId` is omitted and carries verified WorkOS SSO
   provenance when minted for an SSO-required organization.
2. Every authenticated `/v1` route MUST map through one static, auditable
   route-to-allowed-scopes table (`SANDBOX_V1_ROUTE_SCOPES` in
   `src/v1/scopes.ts`). The table MUST declare the explicit, non-empty set of
   scopes the route accepts, and the route MUST refuse a credential whose single
   scope is not in that set:
   - Passive sandbox, chat, event, digest, tool, interaction, and options reads
     MUST accept `sandboxes.v1.read` or `sandboxes.v1.use`.
   - Passive environment, profile, and current-build reads MUST accept
     `sandboxes.v1.read`, `sandboxes.v1.use`, or `sandboxes.v1.config`.
   - `GET /v1/me` MUST accept any of the three scopes.
   - Files, previews, exec, processes, terminals, sandbox lifecycle and
     mutations, and chat mutations and interactions MUST accept ONLY
     `sandboxes.v1.use`.
   - Environment and profile create, update, and delete, builds, build logs, and
     build cancel MUST accept ONLY `sandboxes.v1.config`.
3. `sandboxes.v1.read` MUST be the passive-only grant: sandbox, chat, event,
   digest, tool, interaction, options, environment, profile, and current-build
   reads. It MUST NOT allow any `/files` operation, any mutation, previews,
   exec, processes, or terminals.
4. `sandboxes.v1.use` MUST be the composite headless workflow grant: create,
   files, exec and spawn, terminals, previews, sandbox lifecycle and mutations, chat
   mutations and interactions, delete, and the passive reads in the route table.
   It MUST NOT allow environment or profile configuration mutations, builds,
   build logs, or build cancellation.
5. `sandboxes.v1.config` MUST allow environment and profile create, update, and
   delete, builds, build logs, build cancellation, and the passive reads in the
   route table, including current-build and `GET /v1/me`. It MUST NOT allow
   sandbox, exec, files, previews, processes, terminals, or chat operations.
6. The three scopes MUST be PAT-eligible, MUST NOT require an interactive
   session, and MUST declare no delegation to another scope. Existing Cloud
   Agent and Kilo API tokens MUST NOT receive them implicitly.
7. A headless workflow client MUST be able to run the complete sandbox, files,
   exec, chat, and delete workflow with ONE single `sandboxes.v1.use` token,
   which also permits the passive environment and profile reads that workflow
   needs. A headless client that needs additional capabilities (for example
   `sandboxes.v1.config` or `kilo-gateway:inference`) MAY mint one immutable
   multi-scope PAT holding those scopes in its chosen context.

### Repository credentials

The platform never issues a real token into a sandbox; values the user sets in an
environment or profile pass through as given.

1. The Sandbox DO MUST own one repository credential grant per workspace. It
   MUST issue the grant when it prepares compute, and only for the repositories
   the workspace admitted. A preparation that names any other repository MUST
   fail.
2. The sandbox MUST receive only placeholder aliases for repository access. The
   Sandbox DO MUST refuse to send a preparation whose repository credential is
   not an alias it issued. The platform's egress MUST exchange an alias for a
   contained capability at admission time, on every provider through the same
   admission. Setup and workload Git commands MUST use only repository aliases
   with the trusted credential helper. The wrapper MUST keep its private home
   inaccessible to these commands. The alias record MUST stay outside the checkout.
3. The grant MUST be bound to the sandbox, its current allocation, the
   workspace owner, the exact owning organization, and the machine that
   presents the alias. Admission MUST refuse an alias from another sandbox,
   another machine, or a grant whose owner, organization, or allocation no
   longer matches. Admission MUST NOT require a chat.
4. The grant MUST expire after the credential grant lease. While the sandbox
   runs, the Sandbox DO MUST renew it before it expires, keep its aliases, and
   write the renewal only when the workspace and allocation are unchanged. A
   renewal the broker refuses MUST revoke the grant. A renewal that fails for a
   transient reason MUST keep the grant and retry with backoff.
5. The Sandbox DO MUST revoke the grant when the workspace is deleted, when its
   compute stops, when a preparation fails, and when the allocation is
   replaced. A wake MUST issue a new grant with new aliases. When an
   allocation connects to a ready workspace that clones repositories and no
   usable grant serves it, such as a replacement that restores the retained
   disk without a preparation, the Sandbox DO MUST issue a grant before chats
   bind to it again.
6. A chat MUST use the workspace grant for repository access and MUST NOT mint
   its own repository authority. A chat on a workspace that clones
   repositories MUST fail at once with `repository_access_failed` when the
   workspace has no grant it can use, both when the chat starts and when the
   chat's own grant is renewed. Only a workspace preparation, or an
   allocation that connects to a ready workspace, issues another grant.
7. A repository the platform cannot reach through a contained capability, such
   as self-hosted GitLab on `aws-ec2`, or one the broker denies, MUST fail the
   preparation with `repository_access_denied` before compute starts where the
   refusal is known in advance. That code MUST be reported as not retryable,
   because a new start cannot clear it. A broker that is unavailable, does not
   answer by the preparation deadline, or finds more than one eligible GitHub
   installation MUST fail the preparation as retryable; the public code is
   `prepare_failed`.
8. A create MUST authorize each repository for the same exact owner the Sandbox
   DO issues the grant for, before it registers the sandbox. A repository that
   owner cannot access, such as one only a member's personal GitHub
   installation covers, MUST fail the create with `repository_not_authorized`.
   More than one eligible GitHub installation MUST fail the create as retryable
   with `git_credential_unavailable`.
9. The Worker MUST NOT send a repository token to the Sandbox DO. A token it
   reads to authorize a repository or find its default branch MUST stay in the
   Worker.
10. An environment builder, the machine that builds a saved repository
    environment, MUST receive only placeholder aliases for its repositories on
    every provider. The environment's build object MUST own one grant per
    build and persist it before the first alias leaves the object. A repeated
    input request MUST return the same aliases.
11. A builder grant MUST be bound to its build, the build's allocation and
    actor, the exact owning organization, and the builder machine. Admission
    MUST refuse an alias of another build or another machine, and an alias of
    a build that is no longer preparing or has passed its deadline.
12. The builder MUST retire its grant before it reports a ready build. A ready
    report before the retirement MUST fail the build, also when the builder
    never asked for its input. A build MUST NOT retire a grant it was not
    issued. A renewal that finishes after the retirement MUST NOT restore the
    grant. Only a build admitted before builders received aliases has no grant
    to retire. A repository URL or a GitLab instance that no alias can serve,
    or more repositories than an environment can hold, MUST fail the build at
    once, as not retryable.

### Sandbox allocation precedence

The allocation of a new workspace follows the same order as a new Cloud Agent
chat. Each later rule applies only when the earlier rules do not select an
allocation:

1. An explicit allocation in the request.
2. The selected environment's saved sandbox size.
3. The repository's saved sandbox allocation override.
4. The owner's saved default allocation.
5. The platform default allocation for the provider.

1. A requested allocation MUST win over every saved value.
2. An environment's saved sandbox size and an explicit request MUST NOT be
   skipped because of an egress allowlist or egress audit. If the selected
   sandbox cannot enforce that policy, the request MUST fail with a specific
   error.
3. A repository override or owner default that cannot enforce the workspace's
   egress policy MUST be skipped, and the next rule MUST apply.
4. A new workspace MUST NOT start on a sandbox that another workspace uses. The
   retired shared sandbox MUST NOT be offered or selected.
5. Vercel compute is retired. It MUST NOT be offered or selected, and a saved
   Vercel value MUST be skipped. A workspace or environment build on Vercel
   MUST NOT start compute; it MUST fail with a specific `provider_retired` or
   `workspace_not_programmable` error.
6. On a provider that preserves disks, a stopped workspace MUST resume from its
   preserved disk. On a provider that does not preserve disks, a stopped
   workspace MUST resume from its environment snapshot and MUST NOT claim that
   uncommitted changes survived.

### Provider persistence

| Public provider | Blank / repository / environment | Disk across stop and start | Egress proxy and network secrets |
|---|---|---|---|
| `aws-ec2` (customer-owned) | All three | Durable: the workspace's own volume | Full proxy and network secrets |
| `kilo-managed` (platform-managed, paid or allowlisted) | All three | Durable | Full proxy and network secrets |

1. `GET /v1/sandboxes/options` and every sandbox description MUST report
   `persistence` as `durable` or `ephemeral` for the resolved provider. A
   workspace on the retired `vercel` provider reports `ephemeral`.
2. A durable provider MUST confirm its disk capture before reporting a stop as
   complete.
3. A failed restore MUST NOT silently replace the workspace's disk. The
   workspace MUST report a failed state with a restore failure code, and a start
   with an explicit fresh-disk option MUST be the way to discard it.

### Chats and workspace lifetime

1. A version 2 workspace MUST accept its first chat after creation.
2. Deleting a chat MUST leave its siblings and the workspace usable.
3. Deleting the last chat of a version 2 workspace MUST keep the workspace and
   its sandbox. Only an explicit workspace delete removes it.
4. Deleting the last chat of a version 1 workspace MUST keep the existing
   confirmation and workspace deletion behavior unchanged.
5. A workspace whose deletion has started MUST refuse new chats and new work.
   Stop, interrupt, and delete MUST remain allowed.

### Terminals

1. A terminal MUST be an interactive login shell on a pseudo-terminal. It MUST
   run as the workload user, with the same isolation and environment as exec.
2. A terminal MUST outlive its connection. It MUST keep the newest 64 KiB of
   output written while no client is attached and send it first on the next
   connect.
3. A terminal with no client for 10 minutes, or open for 24 hours, MUST be
   closed. A sandbox MUST refuse a fifth live terminal.
4. At most one client MAY be attached. A newer connection MUST replace the
   older one, which closes with code 4000.
5. A connection MUST close with code 4001 when its credential expires or is
   revoked. The terminal MUST keep running, so the client can reconnect with a
   new credential.
6. When the shell exits, the server MUST send one exit frame with the exit code
   and signal, then close with code 1000. A connect to a terminal that does not
   exist MUST close with code 4004. A client MAY reconnect after any other close
   without an exit frame.
7. Creating a terminal is an active mutation and MAY wake compute. A connect
   MUST NOT wake compute.
8. Terminal input or output in the last 30 seconds MUST count as workspace
   activity for the idle stop. An open terminal without input or output MUST
   NOT keep the sandbox running. A stop, for any reason, MUST end every live
   terminal before it captures the disk; an attached client gets the exit
   message.
9. A sandbox whose runtime cannot run terminals MUST refuse terminal requests
   with `409 terminal_unsupported` until it restarts.

### Listing

1. Listing MUST include active version 2 workspaces with zero chats alongside
   workspaces projected from chats. All results MUST use the same stable order.

### Idempotency

1. Create operations MUST accept an idempotency key that is 1 to 255 printable
   ASCII characters.
2. A repeated request with the same key and the same caller, scope, operation,
   and parent MUST return the recorded result for 24 hours.
3. A repeated request whose body differs from the recorded request MUST fail
   with `409` conflict and MUST NOT execute a second time. Check the request
   hash before renewing a lease or retrying a failed operation.
4. A repeated request while the first is still running MUST fail with a
   retryable `409` conflict and MUST NOT execute a second time.
5. A replay MUST re-authorize the caller and MUST NOT use a receipt after its
   24-hour window.
6. A replay whose resource was deleted MUST return `404` not found.
7. HTTP idempotency for `/v1` MUST use the shared PostgreSQL
   `operation_ledgers` table with domain `sandbox_v1`. The actor is part of the
   ledger identity. The operation key is a JSON tuple of organization,
   operation, parent, and idempotency key, with empty strings for absent
   organization and parent. The 24-hour window starts at first admission.
   Admission and cleanup retain an expired row while a claim is live. The
   analytics outbox cron deletes expired receipts after the claim ends.
8. The ledger receipt uses `canonical_result` with a 4 KiB serialized limit.
   It stores `requestSha256`, `_claimToken`, `resourceId`, `responseStatus`, and
   a compact `responseBody`. Admission requires a claim token generated for
   that attempt. A takeover, reconciliation claim, or failed retry uses a new
   token. Settlement and reconciliation require the current token, so a stale
   claimant cannot overwrite the receipt. Retrying a failure keeps the
   original expiration time.
9. If a buffered exec receipt exceeds 4 KiB, store the response body in
   workspace artifact storage and keep its key and SHA-256 in the ledger.
   Each claim uses a separate object. A replay verifies the saved body
   before returning it. Expiration and workspace deletion remove the object.

### Quota

1. The `container-usage-meter` service is the single concurrency authority for
   `kilo-managed` (Cloudflare Containers). It applies the same limits to
   managed Web chat containers and zero-chat `/v1` sandboxes. It enforces a
   cap of 20 per user across accounts, reduced to 3 when the billed account's
   balance is below $3. The billed account is the organization for an
   organization-funded start and the user for a personal start. The
   organization cap is 50. The meter checks capacity
   atomically under PostgreSQL advisory locks, using an 11-minute heartbeat
   window to count live containers.
2. A managed start refused with `container_limit_reached` MUST return
   `quota_exceeded`. A refused start MUST leave no active workspace allocation.
3. BYOC (`aws-ec2`) uses the customer's provider account. The
   customer's provider sets its concurrency limits. The platform adds no BYOC
   concurrency cap.

## Error Handling

1. Every error response MUST use one envelope with a bounded `kind`, `code`,
   `message`, `retryable` flag, and optional `details`.
2. Status codes MUST be: `400` invalid input, `401` unauthenticated, `402`
   payment required, `403` forbidden, `404` not found, `409` conflict, `413`
   payload too large, `429` rate limited with `Retry-After`, and `503`
   unavailable with `Retry-After`.
3. A passive read MUST NOT allocate or wake compute.
4. An active mutation on stopped compute MUST NOT report success before the
   operation was dispatched. It MUST answer a retryable unavailable error when
   the workspace is still starting, so a caller cannot mistake an accepted wake
   for a completed file or command operation.
5. A refusal MUST NOT disclose another owner's workspace, repository, or
   provider binding.
6. Every refusal and failure path MUST emit one structured log event with a
   stable event name and a fixed reason code, and MUST NOT log tokens, secrets,
   prompts, email addresses, or customer content.

## Not Yet Implemented

1. The `/v1` HTTP routes, authentication, admission, and idempotency
   enforcement are not part of the workspace-first foundation. The three scopes
   and their route mapping in *Credentials and scopes* are the fixed contract;
   the foundation provides workspace registration and shared ledger support.
   The Web UI and existing tRPC routes remain the user surface.
2. Durable process handles, workspace file operations, previews, events, turn
   digests, and environment and profile management ship in later changes.
3. The public SDK and CLI ship after the HTTP surface.
4. Commands a caller runs with exec or spawn do not receive repository
   credentials yet.

## Changelog

### 2026-12-17 -- Git in workload commands

- Setup and exec can read a separate alias record with the image's Git helper.

### 2026-12-17 -- Environment builders use aliases

- Added rules 10 to 12 to *Repository credentials*: environment builders on
  every provider receive only placeholder aliases. The build object owns one
  grant per build, admission binds it to the build and its machine, and the
  builder retires it before a ready report.

### 2026-12-17 -- Chats use the workspace grant

- *Repository credentials* rule 6 now applies: a chat on a version 1 workspace
  gets the workspace aliases and mints no repository authority. A chat fails
  at once when the workspace has no grant it can use.
- *Repository credentials* rule 5: an allocation that connects to a ready
  workspace with no usable grant gets one before chats bind to it.

### 2026-12-17 -- Repository authorization at create

- Added rules 8 and 9 to *Repository credentials*: a create authorizes each
  repository for the exact owner before registration, and the Worker sends no
  repository token to the Sandbox DO.

### 2026-12-16 -- Repository credentials

- Added *Repository credentials*: the Sandbox DO owns one repository grant per
  workspace, the sandbox receives only placeholder aliases, admission needs no
  chat on any provider, and the grant is renewed, revoked, and re-issued with
  the compute. Added the final `repository_access_denied` failure code.

### 2026-12-16 -- Vercel compute retired

- Removed `vercel` from the selectable providers and the persistence matrix.
  Reads still report it for older workspaces, which cannot start compute.

### 2026-12-14 -- Terminals

- Added interactive terminals under `sandboxes.v1.use`, their reconnect and
  close-code contract, and the terminal activity rule.

### 2026-12-08 -- Initial spec

- Defined the workspace contract, modes, allocation precedence, provider
  persistence matrix, zero-chat lifetime, idempotency, quota, and error
  contract for the Cloud Agent sandbox and chat API.
