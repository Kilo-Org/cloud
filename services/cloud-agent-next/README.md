# Kilocode Cloud Worker

A Cloudflare Worker that provides a secure, scalable API for running [Kilocode](https://kilo.ai) AI coding tasks in isolated sandbox environments with GitHub integration.

Every session uses the control plane in [`docs/control-plane.md`](docs/control-plane.md): the Session DO (`src/control-plane/session/`), the Sandbox DO (`src/control-plane/sandbox/`), and `wrapper/src/control-plane/`. The Worker exports those DOs as `SandboxSession` and `SandboxControl`. New sessions are `workspace_*` IDs. The split prepare/initiate API below is a retained public adapter over the same control plane, not a separate runtime.

## Development Setup

### Child session callbacks

An opted-in Cloud Agent can request a callback when it launches a child through
`cloudAgentNext.prepareSession` (or the organization equivalent). Two workspace
destinations are supported:

```json
{ "callbackTarget": { "url": "workspace:<session-id>" } }
{ "callbackTarget": { "url": "workspace:new-chat" } }
```

`workspace:<session-id>` queues the child result into that existing chat. The
server verifies the target exists, belongs to the same user and organization as
the authenticated spawn authority, shares the spawning parent's workspace, is a
root or sibling chat rather than a child session, and is still accessible. The
invoking chat receives its own session id in a `cloud-agent-context` line so it
can pass that id to `spawn_session`; the MCP transport does not carry the
invoking chat's identity, so a callback is scoped to the workspace rather than
cryptographically proven to come from that chat.

`workspace:new-chat` opens a new chat in the parent workspace. Its first message
contains the same child result and the new chat's own session ID. The new chat
inherits the workspace's repository, sandbox and agent, and can itself launch
children when the workspace allows it. Queue retries do not duplicate the chat.

Completion, failure, or interruption sends metadata only: the child's IDs,
status, gate/failure metadata, and an optional `resultTruncated` flag when
output exceeded the 12,000-character limit. Branch and free-text output are
stripped and never sent. The destination chat uses its current authorization.
Delivery uses the existing five-attempt callback retry policy and one persisted
message ID per callback.

Omit `callbackTarget` for no callback. A target outside the spawning parent's
workspace is rejected, as is any target that is a child session. Callback
targets are available only with authenticated spawn authority. Existing HTTP
callback targets remain available to trusted integrations.

### Sandbox images

Local and deployed workers use the native DO-managed containers runtime; the
SDK-backed sandbox classes are retired. `Dockerfile.containers.runtime-free` is
the only native base image. Each new allocation downloads its verified CLI and
wrapper release before startup. It uses Debian's current Git packages; no
third-party APT source is required.

Migration `v15` in `wrangler.jsonc` deleted the retired SDK classes `Sandbox`,
`SandboxSmall`, `SandboxDIND`, `SandboxCodeReview`, and
`SandboxCodeReviewContainment`; they are no longer exported. The remaining
tombstones exported from `src/legacy-runtime-tombstones.ts` are no-op classes.
`SandboxContainment` and `SandboxSmallContainment` have no binding or container, so
drain every session on one (stop or delete it) before deploying; a removed binding
cannot stop, inspect or reclaim a running instance. `VercelSnapshotBuild` keeps its
`VERCEL_SNAPSHOT_BUILD` binding until a future `deleted_classes` migration.

### Managed GitLab requests

Managed GitLab sessions support project REST operations and Git smart-HTTP/LFS
endpoints for their configured repository. REST project selectors use the full
project path; project credentials also support their recorded numeric project ID.
The configured instance base path and outbound container binding remain part of
request authorization.

The request method is part of authorization. A listed project resource answers
the methods its policy allows: credential endpoints answer none, and
configuration, membership and lifecycle endpoints answer reads only. The
project root answers reads only.

### Session Ingest caller credential

`SessionIngestRPC` calls and the history export
(`/internal/session/:sessionId/export`, used by child history hydration and the
bot-runtime root export) require both the binding caller `cloud-agent-next` and
an STS `session-ingest:rpc.cloud-agent` token. RPC calls pass the token as the
trailing `auth` argument; the export sends it as
`x-kilo-service-authorization: Bearer <token>`. Session Ingest refuses a missing
or invalid token. No internal API secret is sent.

The scoped session proxy (`/internal/cloud-agent/v1/*`) does not use the STS
token. It forwards the user bearer in `Authorization` and sends no service
token. Session Ingest authenticates that JWT and, in production, checks the
binding caller.

## API Documentation

### Overview

The preferred flow is the unified `start` / `send` API. The split prepare/initiate flow remains supported as a public adapter:

1. **Start** - Create a session and durably admit the initial turn in one call
2. **Send** - Queue follow-up messages to the same session
3. **Split adapter** - `prepareSession` + `initiateFromKilocodeSessionV2` + `sendMessageV2`

**Endpoints:**

- `start` - Create a session and admit its initial turn
- `send` - Queue a follow-up message
- `prepareSession` - Register a session and its configuration for lazy preparation
- `updateSession` - Update a session's callback target
- `getSession` - Query session metadata (no secrets)
- `getSessionHealth` - Get sandbox health for a session
- `getMessageResult` - Poll lifecycle state and terminal assistant text for one submitted turn
- `initiateFromKilocodeSessionV2` - Start execution on a prepared session
- `sendMessageV2` - Send follow-up messages (output via `/stream` WebSocket)
- `deleteSession` - Delete a session and clean up resources
- `interruptSession` - Interrupt running execution
- `health` - Health check endpoint

### Authentication

All endpoints require a kilocode api token except `/stream` which uses short lived ws tickets.

### Message Result Retrieval

Use the bearer-protected `GET /trpc/getMessageResult` query to poll one durably submitted Cloud Agent turn. Supply `cloudAgentSessionId` and the submitted `messageId`.

```text
GET /trpc/getMessageResult?input={"cloudAgentSessionId":"workspace_<uuid>","messageId":"msg_<id>"}
Authorization: Bearer <kilocode-api-token>
```

The response includes only safe fields: `cloudAgentSessionId`, `messageId`, lifecycle status and timestamps, optional structured `completionSource`, `failure`, `gateResult`, and assistant text correlated to the selected submitted turn. It never returns prompts, tokens, callback details, or raw diagnostics.

| Stored lifecycle state | Public status |
|---|---|
| `queued` | `queued` |
| `accepted` | `running` |
| `completed` | `completed` |
| `failed` | `failed` |
| `cancelled` | `interrupted` |

Missing or cross-user sessions return `FORBIDDEN`. `NOT_FOUND` applies to unknown message IDs, and to a session that passes the access check but has no Session DO state.

## Usage Examples

### TypeScript Client (Recommended)

```typescript
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from './router';

const client = createTRPCClient<AppRouter>({
  links: [
    httpBatchLink({
      url: 'https://your-worker.dev/trpc',
      headers: {
        Authorization: `Bearer ${KILOCODE_TOKEN}`,
      },
    }),
  ],
});

// 1) Prepare a session first (backend-to-backend)
const prepared = await client.prepareSession.mutate({
  githubRepo: 'facebook/react',
  kilocodeOrganizationId: 'your-org-id-here',
  prompt: 'Analyze the project structure',
  mode: 'architect',
  model: 'gpt-4o-mini',
});

// 2) Initiate the prepared session via V2
const ack = await client.initiateFromKilocodeSessionV2.mutate({
  cloudAgentSessionId: prepared.cloudAgentSessionId,
});

// 3) Obtain a stream ticket (short-lived JWT for WebSocket auth)
// Option A: If using Next.js prepareSession API, ticket is included in response
// Option B: Call /stream-ticket endpoint with cloudAgentSessionId
// Pass organizationId whenever the session belongs to an organization; it must
// match the session's organization and your current membership. A personal
// session omits the field.
const ticketResponse = await fetch(
  'https://your-backend.com/api/cloud-agent-next/sessions/stream-ticket',
  {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${USER_SESSION_TOKEN}`,
    },
    body: JSON.stringify({
      cloudAgentSessionId: ack.cloudAgentSessionId,
      organizationId: 'your-org-id-here',
    }),
  }
);
const { ticket } = await ticketResponse.json();

// 4) Connect to /stream with ticket query parameter
const ws = new WebSocket(`wss://your-worker.dev${ack.streamUrl}&ticket=${ticket}`);
ws.onmessage = event => {
  const payload = JSON.parse(event.data);
  console.log('Stream event:', payload.streamEventType, payload.data);
};

// 5) Send follow-up messages
await client.sendMessageV2.mutate({
  cloudAgentSessionId: ack.cloudAgentSessionId,
  prompt: 'Implement the improvements',
  mode: 'code',
  model: 'gpt-4o-mini',
});
```

### Advanced Configuration

Customize the sandbox environment with environment variables, setup commands, and MCP servers. All configurations are set during `prepareSession` and persist across the session lifecycle.

```typescript
const prepared = await client.prepareSession.mutate({
  githubRepo: 'pandemicsyn/velocillama.com',
  kilocodeOrganizationId: '9d278969-5453-4ae3-a51f-a8d2274a7b56', // Optional: omit for personal accounts
  prompt: 'Check if the repo has any open pull requests using the GitHub MCP',
  mode: 'code',
  model: 'anthropic/claude-sonnet-4.5',

  // Optional: Checkout a specific upstream branch instead of the generated kilo/<slug> branch
  upstreamBranch: 'develop',

  // Environment variables - available to all commands and CLI executions
  envVars: {
    SPECIAL_KEY: 'my-name-is-jeff',
    GITHUB_PAT: 'github_pat_11adfadfsomestuff',
  },

  // Setup commands - run during init and on cold starts (after reclone)
  setupCommands: ['npm install', 'npm install -g some-tool'],

  // MCP servers - supports local (command) and remote (URL) transports
  mcpServers: {
    github: {
      type: 'remote',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: {
        Authorization: 'Bearer ${env:GITHUB_PAT}',
      },
      timeout: 120000,
    },
  },
});

await client.initiateFromKilocodeSessionV2.mutate({
  cloudAgentSessionId: prepared.cloudAgentSessionId,
});
```

**Configuration Details:**

- **upstreamBranch**: Specify an existing branch to work on (optional)
  - Default: Creates and uses a generated `kilo/<slug>` branch (derived from the worktree or session ID)
  - Upstream branch behavior: Must exist remotely, fetch + checkout only (no automatic `git pull` between invocations)
  - Generated branch behavior: Reuses a local branch, tracks an existing remote branch, or creates it fresh if neither exists; no automatic `git pull`
  - Validation: Git-compatible names (alphanumeric, dots, dashes, underscores, slashes)
  - Use cases: Working on `main`, `develop`, or existing feature branches
  - Note: Cold starts trigger the initial fetch + checkout from a clean state
- **envVars**: Injected into session environment, persist across sandbox restarts
  - Limits: Max 50 variables, keys max 128 chars, values max 4096 chars
- **encryptedSecrets**: Encrypted environment variables for sensitive values (backend-to-backend only)
  - Format: GCP KMS envelopes in production; RSA+AES envelopes in local development
  - Behavior: Stored encrypted and decrypted just-in-time when injecting into CLI environment
- **setupCommands**: Run in workspace directory with access to env vars
  - Behavior: Non-fatal during initial preparation and cold-start resume; failures are recorded as failed preparation steps, remaining commands still run, and `initiate` does not return HTTP 422
  - Execution: Only re-run on cold starts (when repo is recloned)
  - Limits: Max 20 commands (16,000 chars each), 5-minute inactivity timeout and 8-minute hard timeout per command
- **mcpServers**: Materialized into `KILO_CONFIG_CONTENT.mcp` for the sandbox session
  - Types: `local` (`command` array plus optional `environment`) and `remote` (`url` plus optional `headers`), matching `MCPServerConfigSchema`
  - Values: `environment`/`headers` accept plain strings or encrypted envelopes; envelopes are decrypted when materializing the config
  - Timeout: `timeout` is in milliseconds (`1`–`3600000`)
  - Limits: Max 20 servers; max 50 environment variables or headers per server

**Lifecycle:**

1. Session initiation → Config stored in Durable Object
2. Session resume (warm) → Workspace intact, execution session reattached
3. Session resume (cold start) → Sandbox was recycled: restore Kilo CLI session snapshot, reclone repo, checkout branch, re-run setup commands, re-materialize MCP settings into `KILO_CONFIG_CONTENT.mcp`
4. Environment variables → Always injected into every execution

### Encrypted Secrets (Backend-to-Backend)

For sensitive environment variables like API keys and tokens, the `encryptedSecrets` field provides end-to-end encryption. Secrets are encrypted by the backend before being sent to the cloud-agent worker, stored encrypted in the Durable Object, and only decrypted at the moment they're injected into the CLI process environment.

Production accepts only GCP KMS envelopes. The Worker opens them with `KMS_GCP` and
rejects legacy RSA envelopes without accessing an RSA key. Local development without
`KMS_GCP` uses the legacy RSA+AES envelope:

```typescript
{
  encryptedData: string; // Base64-encoded: IV (16 bytes) + ciphertext + authTag (16 bytes)
  encryptedDEK: string; // Base64-encoded RSA-OAEP encrypted data encryption key
  algorithm: 'rsa-aes-256-gcm';
  version: 1;
}
```

**Local RSA encryption flow:**

1. **Backend encrypts** each secret value:
   - Generate random 256-bit DEK (data encryption key)
   - Encrypt secret with AES-256-GCM using the DEK
   - Encrypt DEK with RSA-OAEP (SHA-256) using the worker's public key
   - Package as envelope with `encryptedData` and `encryptedDEK`

2. **Worker stores** encrypted envelopes in Durable Object metadata

3. **At execution time**, worker decrypts:
   - Decrypt DEK using `AGENT_ENV_VARS_PRIVATE_KEY` (RSA private key)
   - Decrypt secret using DEK with AES-256-GCM
   - Merge decrypted secrets with `envVars` into CLI environment

**Local Worker configuration:**

Set `AGENT_ENV_VARS_PRIVATE_KEY` in the local Worker environment:

```bash
# Generate RSA key pair (if not already done)
openssl genrsa -out private.pem 2048
openssl rsa -in private.pem -pubout -out public.pem

# Add the private PEM as AGENT_ENV_VARS_PRIVATE_KEY in .dev.vars
```

**Security Properties:**

- Secrets are **never stored unencrypted** in the Durable Object
- Decryption happens **just-in-time** when starting CLI process
- Each secret has its own DEK (no key reuse across secrets)
- AES-GCM provides authenticated encryption (integrity + confidentiality)

### Session Preparation (Backend-to-Backend)

The preparation endpoints enable pre-creating sessions before execution starts. This pattern is useful for:

- Large prompts (up to 100KB, avoiding URL size limits)
- Showing "pending" sessions in UI before execution
- Updating session configuration between creation and execution

**Authentication:** These endpoints require dual authentication:

- An STS service token in `x-kilo-service-authorization` carrying this procedure's scope. Production admits only STS; non-production still accepts `x-internal-api-key` matching `INTERNAL_API_SECRET`.
- Standard customer token via `Authorization: Bearer <token>` (user identity)

#### `prepareSession`

Registers a session and its configuration in the Durable Object for lazy preparation. It returns before the workspace is ready: clone, checkout, and setup commands run when the first message is delivered, either through `initiateFromKilocodeSessionV2` or queued by `autoInitiate: true`. Note that **you probably don't want to call this directly** SERIOUSLY - and instead call kilocode-backends prepare-session endpoint which will call this endpoint filled out appropriately.

**Example:**

```typescript
const result = await client.prepareSession.mutate({
  prompt: 'Your task description here...', // Up to 100KB
  mode: 'code',
  model: 'anthropic/claude-sonnet-4.5',
  githubRepo: 'facebook/react',
  kilocodeOrganizationId: 'your-org-id', // Optional
  envVars: { API_KEY: 'secret' }, // Optional
  setupCommands: ['npm install'], // Optional
  mcpServers: {
    /* ... */
  }, // Optional
  upstreamBranch: 'main', // Optional
  autoCommit: true, // Optional
  callbackTarget: {
    type: 'http',
    url: 'https://example.com/callbacks/cloud-agent',
  }, // Optional
});

console.log('Session prepared:', result.cloudAgentSessionId);
// cloudAgentSessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000'
```

**Input:**

- `prompt` (required): Task prompt (max 100KB)
- `mode` (required): Lowercase slug matching `^[a-z][a-z0-9-]*$` that is a built-in (`code`, `plan`, `debug`, `orchestrator`, `ask`), a legacy alias (`build`, `architect`), `custom`, or a `runtimeAgents[].slug` from the payload or profile. Webhook and scheduled origin sessions may also name a repository-defined agent.
- `model` (required): AI model identifier
- `githubRepo` or `gitUrl` (required): Repository to work on
- `githubToken` or `gitToken` (optional, deprecated): Pre-generated authentication token for private repos
- `kilocodeOrganizationId` (optional): Organization ID
- `envVars` (optional): Environment variables (max 50, keys max 128 chars, values max 4096 chars)
- `encryptedSecrets` (optional): Encrypted environment variables for sensitive values (see below)
- `setupCommands` (optional): Setup commands (max 20, each max 16,000 chars, 5-minute inactivity timeout and 8-minute hard timeout per command)
- `mcpServers` (optional): MCP server configurations (max 20)
- `upstreamBranch` (optional): Existing branch to checkout before execution
- `autoCommit` (optional): Auto-commit and push changes after execution
- `callbackTarget` (optional): Callback configuration for execution completion

**Output:**

- `cloudAgentSessionId`: Generated session identifier for later initiation
- `kiloSessionId`: Generated Kilo CLI session ID

#### `updateSession`

Updates a session's callback target.

**Example:**

```typescript
await client.updateSession.mutate({
  cloudAgentSessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  callbackTarget: {
    url: 'https://example.com/callbacks/cloud-agent',
  }, // Set or update
});

// Or clear the callback target:
await client.updateSession.mutate({
  cloudAgentSessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  callbackTarget: null,
});
```

**Input:**

- `cloudAgentSessionId` (required): Session ID to update
- `callbackTarget` (optional, nullable): Callback target (`null` to clear, value to set, `undefined` to skip)

**Update semantics:**

- `undefined`: `callbackTarget` is not changed
- `null`: Clears the stored callback target
- Non-null value: Sets or replaces the callback target

**Output:**

- `success`: Whether the update was successful

**Callback target restrictions:**

- Targets whose URL starts with `session:` are rejected with `BAD_REQUEST` ("Unsupported callback target")
- Targets whose URL starts with `workspace:` are rejected with `BAD_REQUEST`; a workspace callback can only be set when a Cloud Agent parent launches a session

**Lifecycle:**

- Works on any session with stored metadata, including session continuations
- The underlying `tryUpdate` writes the callback target onto the session's persisted metadata
- Returns `BAD_REQUEST` when the session has no stored metadata to update

### V2 Endpoints

V2 endpoints accept requests by storing pending delivery first, then flush messages
through one wrapper delivery path. Output is delivered via the read-only `/stream`
WebSocket for live updates and replay.

**Ack shape (all V2 mutations):**

```ts
{
  cloudAgentSessionId,
  executionId,
  status: 'started',
  streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
  messageId,
  delivery: 'sent' | 'queued'
}
```

`delivery: 'queued'` means the Durable Object accepted and stored the message for asynchronous delivery. `delivery: 'sent'` is preserved for idempotent replays or lower-level flows where the wrapper has already accepted the same durable `messageId`; it is not a separate current execution identity.

**Error responses:**

- `503 Service Unavailable`: Transient error (sandbox connect, workspace setup, etc.) - client should retry

**Endpoints:**

- `initiateFromKilocodeSessionV2`: Prepared-session only (expects `cloudAgentSessionId`).
- `sendMessageV2`: Follow-up messages (expects `cloudAgentSessionId`).

**Streaming output:**

- Obtain a stream ticket via `/stream-ticket` endpoint (or from Next.js `prepareSession` API response)
- Connect to `ws://.../stream?cloudAgentSessionId=...&ticket=<jwt>` with the ticket as a query parameter
- Optional replay: `fromId=<eventId>` to resume from the last seen event

### Stream Event Types

All streaming events use the `StreamEvent` envelope. The `streamEventType` discriminator selects the payload shape inside `data`:

```typescript
interface StreamEvent {
  eventId: number; // Auto-incrementing event ID
  cursor?: number; // Optional replay/mutation cursor
  executionId?: string; // Optional execution binding (absent for message-based events)
  sessionId: string; // Session this event belongs to
  streamEventType: StreamEventType; // Discriminator
  timestamp: string; // ISO 8601 timestamp
  data: unknown; // Payload; structure depends on streamEventType
}
```

The API emits:

**1. `streamEventType: 'kilocode'` - Kilocode CLI Events**

Wraps events from the Kilo CLI / control plane as `{ type, event, properties }`, where `event` repeats `type` and `properties` holds the event payload:

```typescript
{
  eventId: 42,
  executionId: 'exc_01J...', // Optional: absent for message-based events
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  streamEventType: 'kilocode',
  timestamp: '2025-11-03T22:00:00.000Z',
  data: {
    type: 'session.created',
    event: 'session.created',
    properties: {
      info: {
        id: 'kilo-session-uuid',
        // Other session fields...
      }
    }
  }
}
```

There is no top-level `sessionId` field inside `data`. The Kilo session ID lives in `properties` (for example `properties.info.id` on session events or `properties.sessionID` on conversation events).

Common `data.event` values:

- `'session.created'`, `'session.updated'` - Kilo CLI session created or updated
- `'message.part.updated'` - Message part update (streaming text, reasoning, tool state)
- `'session.idle'`, `'session.status'`, `'session.error'` - Session lifecycle and status updates
- `'conversation.message.updated'` - Projected conversation message update
- `'autocommit_started'`, `'autocommit_completed'` - Auto-commit lifecycle
- See [Kilocode CLI documentation](https://github.com/kilocode/kilocode) for complete event types

**2. `streamEventType: 'status'` - System Status**

Infrastructure status messages (initialization, branch operations, configuration):

```typescript
{
  eventId: 43,
  executionId: 'exc_01J...',
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  streamEventType: 'status',
  timestamp: '2025-11-03T22:00:00.000Z',
  data: {
    message: 'Cloning repository facebook/react...'
  }
}
```

**3. `streamEventType: 'output'` - System Output**

Non-JSON stdout/stderr from CLI execution (ANSI escape sequences automatically stripped):

```typescript
{
  eventId: 44,
  executionId: 'exc_01J...',
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  streamEventType: 'output',
  timestamp: '2025-11-03T22:00:00.000Z',
  data: {
    content: 'Installing dependencies...',
    source: 'stdout' | 'stderr'
  }
}
```

**4. `streamEventType: 'error'` - System Errors**

System-level error events (exit codes, stream failures):

```typescript
{
  eventId: 45,
  executionId: 'exc_01J...',
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  streamEventType: 'error',
  timestamp: '2025-11-03T22:00:00.000Z',
  data: {
    error: 'CLI exited with code 1',
    fatal: false,
    errorSource: 'assistant', // Optional
    failureCode: 'payment_required' | 'model_missing', // Optional
    modelNotFoundRuntimeDiagnostics: undefined // Optional
  }
}
```

**5. `streamEventType: 'complete'` - Task Completion**

Final event with execution results (no task history included in streaming):

```typescript
{
  eventId: 46,
  executionId: 'exc_01J...',
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  streamEventType: 'complete',
  timestamp: '2025-11-03T22:00:45.230Z',
  data: {
    exitCode: 0,
    currentBranch: 'kilo/<slug>', // Optional: omitted on detached HEAD
    gateResult: 'pass',
    messageIds: ['msg_abc123']
  }
}
```

### Session Management

Endpoints for querying and managing session state without streaming.

#### `getSession`

Retrieves session metadata without secrets. This query enables the frontend to check session state before initiating, supporting idempotent session execution where page refreshes don't restart already-initiated sessions.

**Type:** Query (not mutation)

**Authentication:** Standard customer token only (`protectedProcedure`) — no backend key required.

**Example:**

```typescript
// Check if session has already been initiated
const session = await client.getSession.query({
  cloudAgentSessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
});

if (session.initiatedAt) {
  console.log('Session already initiated at:', new Date(session.initiatedAt));
  // Connect to existing session instead of re-initiating
} else if (session.preparedAt) {
  console.log('Session prepared but not initiated, safe to start');
}
```

**Input:**

- `cloudAgentSessionId` (required): Session ID to query

**Output (sanitized — no secrets returned):**

```typescript
{
  // Session identifiers
  sessionId: string;              // Cloud-agent session ID
  kiloSessionId?: string;         // Linked Kilocode CLI session UUID
  userId: string;                 // Owner user ID
  orgId?: string;                 // Organization ID (if org account)

  // Repository info (no tokens)
  githubRepo?: string;            // e.g., 'facebook/react'
  gitUrl?: string;                // Raw git URL (without credentials)

  // Execution params
  prompt?: string;                // Task prompt
  mode?: string;                  // Built-in, legacy alias, custom, runtime agent, or repository agent
  model?: string;                 // AI model identifier
  autoCommit?: boolean;           // Auto-commit setting
  upstreamBranch?: string;        // Branch being worked on

  // Lifecycle timestamps (critical for idempotency)
  preparedAt?: number;            // Unix timestamp when prepared
  initiatedAt?: number;           // Unix timestamp when initiated

  // Versioning
  timestamp: number;              // Last update timestamp
  version: number;                // Optimistic concurrency version
}
```

**Error Cases:**

- `FORBIDDEN`: Session does not exist or belongs to a different user (or fails organization access checks)
- `NOT_FOUND`: Session passes the access check but has no stored Session DO state

**Security Notes:**

- Returns metadata only — no secrets (tokens, env var values, etc.)
- Excludes configuration values (env vars, setup commands, MCP server configs)
- Enforces user ownership — cannot query other users' sessions

**Use Cases:**

- **Idempotent initiation**: Check `initiatedAt` before calling `initiateFromKilocodeSessionV2`
- **UI state sync**: Display session status after page refresh
- **Progress tracking**: Show preparation vs initiation state in UI

#### `interruptSession`

Requests interruption of the session's current accepted work and pending queued messages through the owning Session Durable Object. The session remains active and can be used for subsequent tasks.

**Example:**

```typescript
// Interrupt a running session
const result = await client.interruptSession.mutate({
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
});

console.log('Interrupt result:', result);
// {
//   success: true,
//   message: 'Session interruption accepted',
//   processesFound: false
// }
```

**Response:**

```typescript
interface InterruptResult {
  success: boolean;
  message: string; // Human-readable summary
  processesFound: boolean; // Whether matching processes were found
}
```

**Notes:**

- Coordinates interruption through the owning Session Durable Object's `stop()` path; the DO handles signal coordination and physical cleanup, and this route does not tear down provider resources directly
- Returns `{ success: false, message: 'Session not found', processesFound: false }` when the session passes the access check but has no stored metadata. Missing or cross-user sessions fail with `FORBIDDEN`.
- Returns `{ success: false, message: 'No session work to interrupt', processesFound: false }` when there are no accepted current messages or pending queued messages
- Returns `{ success: true, message: 'Session interruption accepted', processesFound: false }` when the DO accepts the interrupt
- Non-destructive: Session remains active and can continue to be used
- Use case: Cancel stuck operations, stop unintended long-running tasks, or reset session state
- Streaming behavior: Interrupting settles open messages as `cancelled` and emits `streamEventType: 'cloud.message.failed'` with `status: 'interrupted'` and `reason: 'interrupted'`. Auto-commit can still run after cancellation is confirmed when configured and the agent is idle and available. A `complete` event is not sent when an execution is interrupted.

## Development

### Prerequisites

- Cloudflare Workers CLI (`wrangler`)

### Setup

1. Install dependencies:

```bash
pnpm install
```

2. Configure environment variables:

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your credentials
# The worker will reuse the Authorization bearer token as the kilo code api token (because thats what it is).
```

3. Run locally:

```bash
pnpm --filter cloud-agent-next dev
```

### Local Development with the native image

The `dev` named environment in [`wrangler.jsonc`](wrangler.jsonc) uses
`./Dockerfile.containers.runtime-free` for the native sandbox container image and sets
`KILOCODE_BACKEND_BASE_URL=http://localhost:3000`, which you will almost
certainly want to override. Cloudflare builds the image automatically when you
run the dev environment.

The development launcher builds and publishes runtime artifacts to local Wrangler R2,
then injects their descriptor hashes. It needs Bun, Docker and registry access on the
first start, but no remote runtime bucket credentials. Restart after wrapper changes.
Local and HTTP E2E workers share the explicit `.wrangler/state` persistence location.
ARM Docker hosts require linux/amd64 emulation for the pinned CLI distribution.

#### Environment Variables

Copy and configure `.dev.vars`:

```bash
cp .dev.vars.example .dev.vars
```

Production internal HTTP and tRPC routes require route-scoped STS tokens in `x-kilo-service-authorization`. Local requests can still use `x-internal-api-key`. The user token stays in `Authorization`. Balance bypass requires a separate scoped service token in `x-kilo-balance-bypass-authorization`; when paired with an action token, both must name the same workload. Mixed credentials are refused. The resource metadata lives at `/.well-known/oauth-protected-resource/internal`.

#### Web sender credentials

Confirmed Vercel production Web sends only scoped STS to
`https://cloud-agent-next.kilosessions.ai`. It does not follow redirects or fall back to the shared key.
The tRPC sender covers session preparation, cleanup, and eligible balance bypasses. The user or
delegated bearer stays in `Authorization`. Internal HTTP uses route-scoped tokens for billing,
BYOC, stream close, widget approval keys, and AWS setup.

Local tRPC uses development STS with the registered local issuer and canonical loopback Worker.
Internal HTTP and other non-production requests keep the legacy credential.

#### Running

```bash
# Start the worker in dev mode with the dev environment
pnpm --filter cloud-agent-next dev -- --env dev

# Or directly with the native startup script (sets the Docker endpoint and
# the ARM egress image):
cd services/cloud-agent-next && scripts/dev.sh --env dev
```

### GitHub Actions Deployment

Cloud Agent Next deploys through `.github/workflows/deploy-cloud-agent-next.yml`. It
runs on `main` for the `production` environment and is invoked by
`.github/workflows/deploy-workers.yml` (automatic detection, ordered deployment, or manual
selection) or directly by `.github/workflows/worker-version-deploy.yml` for a pinned
version.

The workflow checks out the repo, installs dependencies with pnpm, builds the runtime
handoff, and deploys inside `services/cloud-agent-next/`. Instead of a static secret, it
mints short-lived STS deploy and runtime tokens from GitHub OIDC under
`services/sts/policy/ci-deploy-cloud-agent-next.yaml`; each token is scoped to the
`cloud-agent-next` script and revoked before the job ends. No `CLOUDFLARE_API_TOKEN`
repository secret is required.

**Deployment drain prerequisite:** migration `v15` in `wrangler.jsonc` already deleted
the retired SDK classes `Sandbox`, `SandboxSmall`, `SandboxDIND`, `SandboxCodeReview`,
and `SandboxCodeReviewContainment`. The remaining tombstones exported by
`src/legacy-runtime-tombstones.ts` are no-op classes. `SandboxContainment` and
`SandboxSmallContainment` have no binding or container, so before deploying stop or delete
every session still running on one and confirm none remain; the new Worker cannot reach
them, so an instance left running cannot be stopped, inspected or reclaimed through the
Worker afterwards. `VercelSnapshotBuild` keeps its `VERCEL_SNAPSHOT_BUILD` binding until a
future `deleted_classes` migration.

Cloud Agent Next owns its operational reporting projection. Deploy the reporting database migration before this worker release and provision `cloud-agent-next-report-queue` plus `cloud-agent-next-report-queue-dlq` with four-day message retention. A deployed `dev` environment requires isolated `cloud-agent-next-report-queue-dev` and `cloud-agent-next-report-queue-dlq-dev` resources with the same retention. New sessions synchronously create their reporting anchor before setup; queued run reports do not synthesize parents when an anchor is absent.

### Testing

This project uses a dual testing approach with separate configurations for unit and integration tests:

#### Unit Tests (Node.js)

Fast tests that run in Node.js with full mocking support. Use these for testing pure business logic, utilities, and functionality that doesn't require the Cloudflare Workers runtime.

```bash
# Run unit tests (src/**/*.test.ts, scripts/**/*.test.ts, test/unit/**/*.test.ts)
pnpm --filter cloud-agent-next test

# Watch mode
pnpm --filter cloud-agent-next test:watch
```

**When to use:** Testing pure TypeScript logic, utility functions, type guards, data transformations, and any code that doesn't directly interact with Cloudflare Workers APIs (Durable Objects, queues, KV, etc.).

#### Integration Tests (Cloudflare Workers Runtime)

Tests that run in the actual Cloudflare Workers runtime via Miniflare using `@cloudflare/vitest-plugin`. These tests have access to real Durable Objects, queues, and other Workers APIs through the `cloudflare:test` module.

```bash
# Run integration tests (test/integration/**/*.test.ts)
pnpm --filter cloud-agent-next test:integration

# Watch mode
pnpm --filter cloud-agent-next test:integration:watch

# Run unit, integration, and wrapper tests
pnpm --filter cloud-agent-next test:all
```

**When to use:** Testing Durable Object behavior, queue consumers, WebSocket handling, SQLite storage, alarms, and any functionality that depends on the Cloudflare Workers runtime. Integration tests use utilities like `runInDurableObject`, `createMessageBatch`, and `getQueueResult` from `cloudflare:test`.

Terminal lifecycle fixtures use `installFakeRuntimeProxyPeer` for credential
issuance while retaining real Session DO notifications. A fake wrapper answers
`session.prepare` with `session.ready` before terminal operations begin.

#### Other Quality Checks

```bash
# Type checking (this service and its nested wrapper workspace)
pnpm --filter cloud-agent-next typecheck:wrapper

# Linting
pnpm --filter cloud-agent-next lint

# Formatting
pnpm --filter cloud-agent-next format
pnpm --filter cloud-agent-next format:check
```

## Architecture

### Sandbox and Session Model

- **Session**: one Session DO per `workspace_*` session ID. It owns the message queue and states, route view, event log, questions, callbacks and the client stream.
- **Sandbox**: one Sandbox DO per sandbox ID. It owns the physical allocation, provider lease, wrapper socket, credentials and idle stop.
- **Standalone ownership**: a session without a workspace gets its own exclusive sandbox.
- **Workspace ownership**: a workspace gets its own exclusive sandbox, containing any number of sessions. Only sessions in that workspace share its sandbox, runtime and MCP configuration. Independent workspaces and standalone sessions never share a sandbox.
- **Worktree**: a shared checkout and chat group. A worktree chat gets a `worktree_*` ID and the path `/workspace/<org>/<user>/worktrees/<worktreeId>`; isolated sessions use `/workspace/app`.
- **Wrapper**: one control wrapper per sandbox. It connects to the Sandbox DO, prepares routes, supervises Kilo, submits prompts and reports turn outcomes.

All new functionality targets these two ownership forms. Legacy owner-scoped shared sandbox keys
(`org-*`, `usr-*`, `bot-*`, `ubt-*`) are decode-only. Existing compatibility and cleanup code for
historical shared sandboxes is not a requirement to support or extend for new features.

### Session Lifecycle

- **Create (`start`)**: creates the ownership row, registers metadata, and durably admits the canonical initial turn in one Session DO call.
- **Split adapters**: `prepareSession` registers a session without initiating it. `initiateFromKilocodeSessionV2` reconstructs the stored initial turn and admits it. `sendMessageV2` queues follow-ups. They use the same Session DO and control plane.
- **Prepare (`send`)**: the Session DO queues the message and asks the Sandbox DO to prepare an allocation. The Sandbox DO launches the wrapper; the wrapper clones the repository, checks out the branch, runs setup commands, configures MCP servers, starts Kilo and reports ready.
- **Deliver**: the Session DO sends queued messages to the Sandbox DO, which writes them to the wrapper socket. The wrapper submits them to Kilo; events and the turn outcome flow back through the Sandbox DO to the Session DO and `/stream`.
- **Recovery**: after sandbox loss, the next message prepares a new sandbox. A cold start restores the Kilo session snapshot, reclones the repository, checks out the branch, re-runs setup commands and rewrites MCP settings.
- **Idle**: the wrapper socket is the liveness signal. After a close or 45 seconds without a heartbeat the allocation is `disconnected`; it stops at the earlier of the reconnect window and the idle deadline, and the next message prepares a new sandbox.

### Session Linking

Cloud-agent sessions are linked to Kilocode CLI sessions:

- **Cloud → Kilo**: session creation stores the Kilo session ID and lineage.
- **Kilo → Cloud**: the backend's `cli_sessions_v2.cloud_agent_session_id` column provides reverse lookup.

### Identifiers & Paths

- **Session ID**: `workspace_${uuid}`
- **Worktree ID**: `worktree_${uuid}`
- **Message ID**: durable `msg_*` identity, also passed to Kilo as the user message ID
- **Sandbox ID**: neutral `sbx-*` placement key with its kind stored in session metadata; older prefixed keys remain readable for compatibility
- **Workspace Path**: `/workspace/app` for isolated single-session sandboxes; a V2 multi-repository environment checks out under `/workspace/<leaf>` (or `/workspace` for multiple repositories). Worktree sessions use `/workspace/<org>/<user>/worktrees/<worktreeId>`, or `/workspace/<user>/worktrees/<worktreeId>` for personal accounts
- **Branch**: `kilo/<slug>` (generated default, derived from the worktree or session ID) or the specified upstream branch

### GitHub Integration

- Repository preparation/cloning occurs during wrapper preparation using `wrapper/src/control-plane/repository-preparation.ts` (called from `wrapper/src/control-plane/prepare.ts`); `src/workspace.ts` only computes workspace paths. Devcontainer support and its sandbox namespace are retired. Stored devcontainer sessions cannot access that runtime.
- Branch handling:
  - **Default**: Creates isolated generated `kilo/<slug>` branches for each session (derived from the worktree or session ID)
  - **Upstream branches**: Use `upstreamBranch` to work on existing branches (e.g., `main`, `develop`)
  - Upstream branches must exist remotely; fetch + checkout only (no automatic `git pull`)
  - Rationale: Fetch-only approach for upstream branches provides consistent, predictable state
  - Generated branches reuse a local branch, track an existing remote branch, or are created fresh if not found; no automatic `git pull` runs for either generated or upstream branches
- Works with both public and private repositories
- After cloning, git user/email defaults to `Kilo Code Cloud <agent@kilocode.ai>` per `configureWorkspaceGitAuthor` in `wrapper/src/session-bootstrap.ts`

#### GitHub App Token Generation

For V2 routes (`sendMessageV2`, `initiateFromKilocodeSessionV2`), the cloud-agent resolves GitHub App installation tokens via the shared `git-token-service` Worker (`GIT_TOKEN_SERVICE` service binding).

**How it works:**

1. **Delegated resolution**: The worker calls `git-token-service` RPC (see `src/services/git-token-service-client.ts`) to look up the installation ID for the repo and mint an installation access token. Token caching and GitHub App credentials live in `git-token-service`.
2. **Managed GitLab tokens**: The same client resolves and refreshes managed GitLab tokens; `gitlabTokenManaged` is persisted in session metadata so wrapper readiness/delivery preparation can refresh it on current admissions.

**Configuration:**

- `GIT_TOKEN_SERVICE`: service binding to the `git-token-service` Worker (prod) / `git-token-service-dev` (dev). Configured in `wrangler.jsonc`.
- `GITHUB_APP_SLUG` / `GITHUB_APP_BOT_USER_ID` (and the Lite equivalents): used only for git commit author attribution — not for token generation.

**Benefits:**

- No need to pass `githubInstallationId` — resolved centrally by `git-token-service`
- GitHub App credentials and token cache kept in a single shared Worker
- Fresh tokens on-demand rather than at session start
- No token expiry issues during long sessions
