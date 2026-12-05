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

Completion, failure, or interruption sends the child's IDs, status, branch, and
up to 12,000 characters of output. The destination chat uses its current
authorization. Delivery uses the existing five-attempt callback retry policy and
one persisted message ID per callback.

Omit `callbackTarget` for no callback. A target outside the spawning parent's
workspace is rejected, as is any target that is a child session. Callback
targets are available only with authenticated spawn authority. Existing HTTP
callback targets remain available to trusted integrations.

#### Callback queue retention and replay

The callback consumer keeps `max_retries` at four, so
`CALLBACK_DELIVERY_MAX_ATTEMPTS` stays at five attempts. A retryable answer that
fails the fifth attempt is not acknowledged: the queue moves the message, with
its original job body, to `cloud-agent-next-callback-queue-dlq`. Nonretryable
answers are still logged and acknowledged, and the retry delays are unchanged.
Each exhausted delivery logs the stable tag `callback_delivery_dead_lettered`
with the session identity and attempt count, and no payload or headers.

- **Provisioning.** Cloudflare creates the named DLQ in the source queue's
  jurisdiction when it is absent, so no separate step is required. A `dev`
  deploy uses `cloud-agent-next-callback-queue-dlq-dev`.
- **Access.** The DLQ has the same Cloudflare Queues access as the source
  queue. The same operators can read stored job bodies, including any legacy
  target headers. Never copy a body into a ticket, log or chat.
- **Retention.** A DLQ without a consumer keeps messages for four days, then
  deletes them.
- **Replay.** Replay is manual and at least once, in three steps: pull the
  message from the dead-letter queue with a pull consumer or the Queues HTTP
  API, publish the original job body to the source queue, then acknowledge the
  retained copy only after the publish succeeds. A failure before the publish
  leaves the copy available for another attempt. A replay gets a fresh
  five-attempt budget and can duplicate a delivery, so receivers deduplicate on
  `payload.idempotencyKey` when it is present. There is no automatic replay.
  Retention is four days, and retention does not make the job acceptable: the
  stored target headers can contain credentials that expire before then, and
  the receiver can still reject the replay.

### Sandbox images

Local and deployed workers use the native DO-managed containers runtime; the
SDK-backed sandbox classes are retired. `Dockerfile.containers.runtime-free` is
the only native base image. Each new allocation downloads its verified CLI and
wrapper release before startup. It uses Debian's current Git packages; no
third-party APT source is required.

The retired SDK class names remain exported as no-op tombstones so their
historical migrations and stored instances stay valid. They have no binding or
container, so drain every session on a retired class (stop or delete it) before
deploying; a removed binding cannot stop, inspect or reclaim a running instance.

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

### Session Ingest caller credential (`SESSION_INGEST_CALLER_AUTH`)

The scoped session proxy and the child history export call Session Ingest over
the `SESSION_INGEST` binding (`src/session-ingest-caller-auth.ts`). Unset, empty
or `legacy` sends the internal API secret in `X-Internal-Secret`, as before.
`binding` sends no credential header and never reads the secret. The binding declares the
logical caller `cloud-agent-next` in both environments. Any other switch value fails closed.
Production sets `binding`; `env.dev` leaves it unset, so local `pnpm dev` keeps sending the
secret to the local receiver, whose caller acceptance stays `legacy-only`.

Session Ingest's HTTP receiver must accept binding callers first; its separate RPC setting does
not change how HTTP is authenticated. Rollback is `legacy`, while the receiver still accepts
the internal secret (`legacy-and-binding`).

## API Documentation

### Overview

The preferred flow is the unified `start` / `send` API. The split prepare/initiate flow remains supported as a public adapter:

1. **Start** - Create a session and durably admit the initial turn in one call
2. **Send** - Queue follow-up messages to the same session
3. **Split adapter** - `prepareSession` + `initiateFromKilocodeSessionV2` + `sendMessageV2`

**Endpoints:**

- `start` - Create a session and admit its initial turn
- `send` - Queue a follow-up message
- `prepareSession` - Create a fully prepared session with workspace, git clone, and configuration
- `updateSession` - Update a prepared (not yet initiated) session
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
| `interrupted` | `interrupted` |
| Pending-only compatibility row | `queued` |

The query returns `NOT_FOUND` for missing sessions, cross-user session lookups, and unknown message IDs.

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

  // Optional: Checkout a specific upstream branch instead of creating session/<sessionId>
  upstreamBranch: 'develop',

  // Environment variables - available to all commands and CLI executions
  envVars: {
    SPECIAL_KEY: 'my-name-is-jeff',
    GITHUB_PAT: 'github_pat_11adfadfsomestuff',
  },

  // Setup commands - run during init and on cold starts (after reclone)
  setupCommands: ['npm install', 'npm install -g some-tool'],

  // MCP servers - supports stdio (local), sse, and streamable-http transports
  mcpServers: {
    github: {
      type: 'streamable-http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: {
        Authorization: 'Bearer ${env:GITHUB_PAT}',
      },
      timeout: 120,
    },
  },
});

await client.initiateFromKilocodeSessionV2.mutate({
  cloudAgentSessionId: prepared.cloudAgentSessionId,
});
```

**Configuration Details:**

- **upstreamBranch**: Specify an existing branch to work on (optional)
  - Default: Creates and uses `session/<sessionId>` branch
  - Upstream branch behavior: Must exist remotely, fetch + checkout only (no automatic pull between invocations)
  - Session branch behavior: Tries remote first, creates fresh if not found, lenient pull
  - Validation: Git-compatible names (alphanumeric, dots, dashes, underscores, slashes)
  - Use cases: Working on `main`, `develop`, or existing feature branches
  - Note: Cold starts trigger the initial fetch + checkout from a clean state
- **envVars**: Injected into session environment, persist across sandbox restarts
  - Limits: Max 50 variables, keys/values max 256 chars
- **encryptedSecrets**: Encrypted environment variables for sensitive values (backend-to-backend only)
  - Format: RSA+AES envelope encryption per secret (see below)
  - Behavior: Decrypted just-in-time when injecting into CLI environment
  - Security: Never stored unencrypted; requires `AGENT_ENV_VARS_PRIVATE_KEY` worker secret
- **setupCommands**: Run in workspace directory with access to env vars
  - Behavior: Fail-fast on `initiate` (returns 422 with `sessionId`), lenient on `resume`
  - Execution: Only re-run on cold starts (when repo is recloned)
  - Limits: Max 20 commands (500 chars each), 2-minute timeout per command
- **mcpServers**: Written to `.kilocode/cli/global/settings/mcp_settings.json`
  - Types: `stdio` (local process), `sse` (Server-Sent Events), `streamable-http`
  - Limits: Max 20 servers

**Lifecycle:**

1. Session initiation → Config stored in Durable Object
2. Session resume (warm) → Workspace intact, execution session reattached
3. Session resume (cold start) → Sandbox was recycled: restore Kilo CLI session snapshot, reclone repo, checkout branch, re-run setup commands, re-write MCP settings
4. Environment variables → Always injected into every execution

### Encrypted Secrets (Backend-to-Backend)

For sensitive environment variables like API keys and tokens, the `encryptedSecrets` field provides end-to-end encryption. Secrets are encrypted by the backend before being sent to the cloud-agent worker, stored encrypted in the Durable Object, and only decrypted at the moment they're injected into the CLI process environment.

**Envelope Format:**

Each secret uses RSA+AES envelope encryption:

```typescript
{
  encryptedData: string; // Base64-encoded: IV (16 bytes) + ciphertext + authTag (16 bytes)
  encryptedDEK: string; // Base64-encoded RSA-OAEP encrypted data encryption key
  algorithm: 'rsa-aes-256-gcm';
  version: 1;
}
```

**Encryption Flow:**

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

**Worker Configuration:**

The worker requires the `AGENT_ENV_VARS_PRIVATE_KEY` secret to decrypt secrets:

```bash
# Generate RSA key pair (if not already done)
openssl genrsa -out private.pem 2048
openssl rsa -in private.pem -pubout -out public.pem

# Set the private key as a worker secret
wrangler secret put AGENT_ENV_VARS_PRIVATE_KEY < private.pem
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

- `x-internal-api-key` header matching `INTERNAL_API_SECRET` env var (server-to-server trust)
- Standard customer token via `Authorization: Bearer <token>` (user identity)

#### `prepareSession`

Creates a session in "prepared" state with all configuration stored in the Durable Object. Note that **you probably don't want to call this directly** SERIOUSLY - and instead call kilocode-backends prepare-session endpoint which will call this endpoint filled out appropriately.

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
- `mode` (required): Agent mode (`code`, `architect`, `ask`, `debug`, `orchestrator`)
- `model` (required): AI model identifier
- `githubRepo` or `gitUrl` (required): Repository to work on
- `githubToken` or `gitToken` (optional, deprecated): Pre-generated authentication token for private repos
- `kilocodeOrganizationId` (optional): Organization ID
- `envVars` (optional): Environment variables (max 50, keys/values max 256 chars)
- `encryptedSecrets` (optional): Encrypted environment variables for sensitive values (see below)
- `setupCommands` (optional): Setup commands (max 20, each max 500 chars)
- `mcpServers` (optional): MCP server configurations (max 20)
- `upstreamBranch` (optional): Existing branch to checkout before execution
- `autoCommit` (optional): Auto-commit and push changes after execution
- `callbackTarget` (optional): Callback configuration for execution completion

**Output:**

- `cloudAgentSessionId`: Generated session identifier for later initiation
- `kiloSessionId`: Generated Kilo CLI session ID

#### `updateSession`

Updates a prepared (but not yet initiated) session.

**Example:**

```typescript
await client.updateSession.mutate({
  cloudAgentSessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
  mode: 'architect', // Update mode
  envVars: { NEW_VAR: 'value' }, // Add/update env vars
  // Or clear fields:
  githubToken: null, // Clear token
  setupCommands: [], // Clear all setup commands
});
```

**Input:**

- `cloudAgentSessionId` (required): Session ID from `prepareSession`
- `mode` (optional): Update mode (`null` to clear, `undefined` to skip)
- `model` (optional): Update model (`null` to clear, `undefined` to skip)
- `githubToken` (optional): Update GitHub token (`null` to clear)
- `gitToken` (optional): Update git token (`null` to clear)
- `autoCommit` (optional): Update auto-commit setting (`null` to clear)
- `envVars` (optional): Update environment variables (`{}` to clear all)
- `setupCommands` (optional): Update setup commands (`[]` to clear all)
- `mcpServers` (optional): Update MCP servers (`{}` to clear all)

**Update semantics:**

- `undefined`: Field is not changed
- `null`: Scalar field is cleared
- `{}` or `[]`: Collection is cleared
- Non-empty value: Field is updated

**State machine:**

- Only works on prepared sessions (after `prepareSession`, before initiation)
- Returns error if session hasn't been prepared or has already been initiated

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

All streaming events use the `streamEventType` discriminator field for type-safe event handling. The API emits:

**1. `streamEventType: 'kilocode'` - Kilocode CLI Events**

Wraps JSON events from the Kilocode CLI, preserving all original fields:

```typescript
{
  streamEventType: 'kilocode',
  payload: {
    type: 'tool_use',           // CLI event type
    tool: 'read_file',           // Tool name
    input: { path: 'test.ts' }   // Tool arguments
  },
  sessionId?: 'workspace_123e4567-e89b-12d3-a456-426614174000'  // Optional session binding
}
```

Common `payload.type` values:

- `'tool_use'` - Tool execution (read_file, write_to_file, execute_command, etc.)
- `'progress'` - Step-by-step progress updates
- `'status'` - Status messages from Kilocode
- See [Kilocode CLI documentation](https://github.com/kilocode/kilocode) for complete event types

**2. `streamEventType: 'status'` - System Status**

Infrastructure status messages (initialization, branch operations, configuration):

```typescript
{
  streamEventType: 'status',
  message: 'Cloning repository facebook/react...',
  timestamp: '2025-11-03T22:00:00.000Z',
  sessionId?: 'workspace_123e4567-e89b-12d3-a456-426614174000'
}
```

**3. `streamEventType: 'output'` - System Output**

Non-JSON stdout/stderr from CLI execution (ANSI escape sequences automatically stripped):

```typescript
{
  streamEventType: 'output',
  content: 'Installing dependencies...',
  source: 'stdout' | 'stderr',
  timestamp: '2025-11-03T22:00:00.000Z',
  sessionId?: 'workspace_123e4567-e89b-12d3-a456-426614174000'
}
```

**4. `streamEventType: 'error'` - System Errors**

System-level error events (exit codes, stream failures):

```typescript
{
  streamEventType: 'error',
  error: 'CLI exited with code 1',
  details?: any,                         // Optional error context
  timestamp: '2025-11-03T22:00:00.000Z',
  sessionId?: 'workspace_123e4567-e89b-12d3-a456-426614174000'
}
```

**5. `streamEventType: 'complete'` - Task Completion**

Final event with execution results (no task history included in streaming):

```typescript
{
  streamEventType: 'complete',
  taskId: 'task_abc123',
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',  // Always present
  exitCode: 0,
  metadata: {
    executionTimeMs: 45230,
    workspace: '/workspace/org-id/user-id/sessions/workspace_123e4567-e89b-12d3-a456-426614174000',
    userId: 'user-id',
    startedAt: '2025-11-03T22:00:00.000Z',
    completedAt: '2025-11-03T22:00:45.230Z'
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
  mode?: 'architect' | 'code' | 'ask' | 'debug' | 'orchestrator';
  model?: string;                 // AI model identifier
  autoCommit?: boolean;           // Auto-commit setting
  upstreamBranch?: string;        // Branch being worked on

  // Configuration metadata (counts only, no values)
  envVarCount?: number;           // Number of configured env vars
  setupCommandCount?: number;     // Number of setup commands
  mcpServerCount?: number;        // Number of MCP servers

  // Lifecycle timestamps (critical for idempotency)
  preparedAt?: number;            // Unix timestamp when prepared
  initiatedAt?: number;           // Unix timestamp when initiated

  // Versioning
  timestamp: number;              // Last update timestamp
  version: number;                // Optimistic concurrency version
}
```

**Error Cases:**

- `NOT_FOUND`: Session not found (either doesn't exist or belongs to different user)

**Security Notes:**

- Returns metadata only — no secrets (tokens, env var values, etc.)
- Configuration counts (envVarCount, setupCommandCount, mcpServerCount) instead of actual values
- Enforces user ownership — cannot query other users' sessions

**Use Cases:**

- **Idempotent initiation**: Check `initiatedAt` before calling `initiateFromKilocodeSessionV2`
- **UI state sync**: Display session status after page refresh
- **Progress tracking**: Show preparation vs initiation state in UI

#### `interruptSession`

Kills all running Kilocode processes associated with a session. The session remains active and can be used for subsequent tasks.

**Example:**

```typescript
// Interrupt a running session
const result = await client.interruptSession.mutate({
  sessionId: 'workspace_123e4567-e89b-12d3-a456-426614174000',
});

console.log('Interrupt result:', result);
// {
//   success: true,
//   killedProcessIds: ['proc_123', 'proc_456'],
//   failedProcessIds: [],
//   message: 'Interrupted execution: killed 2 process(es)'
// }
```

**Response:**

```typescript
interface InterruptResult {
  success: boolean;
  killedProcessIds: string[]; // IDs of successfully killed processes
  failedProcessIds: string[]; // IDs of processes that failed to kill
  message: string; // Human-readable summary
}
```

**Notes:**

- Idempotent: Safe to call multiple times; returns success even if no processes are running
- Non-destructive: Session remains active and can continue to be used
- Process identification: Only kills processes with `kilocode` in their command and matching workspace path
- Use case: Cancel stuck operations, stop unintended long-running tasks, or reset session state
- Streaming behavior: Interrupts emit `streamEventType: 'interrupted'` and short-circuit post-exec steps (auto-commit, task discovery). A `complete` event with `taskId` is not sent when an execution is interrupted.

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

The Hono `/internal/*` routes (billing, BYOC, `streams/close`, `widgets/approval-key`) take only
STS where `ENVIRONMENT=production`, whatever `INTERNAL_ROUTES_CREDENTIAL_ACCEPT` says; other
environments read that selector. The Web sender's own credential is not part of that selector:
confirmed Vercel production is pinned to STS and every other deployment keeps the shared key.
`POST /internal/byoc/aws/setup` is the temporary exception: the Web sender now sends the scoped
`cloud-agent-next:byoc.aws-setup` token on confirmed production, so production admits either that
token or `x-internal-api-key` there, and never both on one request, until the shared-secret arm
is removed.
`prepareSession`, `updateSession`, `cleanupSession` and both
`x-skip-balance-check` bypasses read `INTERNAL_CREDENTIAL_ACCEPT`. Unset or `legacy-only` keeps
`x-internal-api-key`. `legacy-and-sts` and `sts-only` also need `STS_ENVIRONMENT` and take an STS
service token of audience `cloud-agent-next` with the action's one scope in
`x-kilo-service-authorization: Bearer <jwt>` (`src/internal-service-auth.ts`); the user stays in
`Authorization`. A balance bypass then needs a separate `cloud-agent-next:balance.bypass` token in
`x-kilo-balance-bypass-authorization`: with an admitted action it must name the same workload;
without one, the request must carry an authenticated user that is not a delegated Cloud Agent
authority. Both credentials together are refused, an STS refusal never falls back to the shared
secret, and a refused bypass runs the normal balance check. STS challenges name
`/.well-known/oauth-protected-resource/internal` (resource `<origin>/internal`), which answers
only while a guard admits STS and lists exactly those guards' scopes; otherwise it is a 404.

`INTERNAL_API_CALLER_ACCEPT` is independent of the Hono routes and is off by default. Where
`INTERNAL_CREDENTIAL_ACCEPT` permits legacy credentials, `legacy-and-binding` also admits native
`kilo-code-review-worker` props for `prepareSession` and `updateSession`. Its admitted
`prepareSession` can request the parent balance bypass; `initiateFromKilocodeSessionV2` and
`sendMessageV2` can request a binding bypass with a regular customer bearer. A binding request
must call one procedure and must not include a service, balance, or shared-key credential.
`binding-only` removes the legacy option on those same edges, without turning off a separately
allowed STS credential. It is not suitable while any of their legacy senders still uses the
shared key. `cleanupSession`, other mutations, and Hono routes do not take binding admission.

#### Web sender credential switches

The `kilocode-app` switches below are independent. Unset, empty or `legacy` keeps the shared
key. `sts` requires the production Web workload and `CLOUD_AGENT_NEXT_API_URL` set to exactly
`https://cloud-agent-next.kilosessions.ai`. The sender does not follow redirects or fall back to
the shared key on STS failure. The confirmed Vercel production deployment (`VERCEL_ENV` and
`VERCEL_TARGET_ENV` both `production`) is pinned to `sts` whatever a switch says; staging,
previews and local development read them.

- `CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH` covers `prepareSession`, `cleanupSession`, and eligible
  balance bypasses. The user or delegated bearer stays in `Authorization`. Enable this switch
  only after `INTERNAL_CREDENTIAL_ACCEPT=legacy-and-sts` is in effect.
- `CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH` sends the route-scoped service token on the billing,
  BYOC, stream close, and widget approval-key routes. Production routes accept nothing else, so
  the production Web sender must stay on `sts`. The AWS setup route is pinned to its
  `cloud-agent-next:byoc.aws-setup` scope on confirmed production instead of reading either
  switch, and keeps the shared secret elsewhere.

A non-production deployment can roll the tRPC sender back to `legacy` (or unset) while its
receiver still accepts legacy; confirmed production has no such arm. Keep tRPC in
`legacy-and-sts` when using the
[Code Review binding](../code-review-infra/README.md#cloud-agent-next-caller-credential).

#### Running

```bash
# Start the worker in dev mode with the dev environment
pnpm --filter cloud-agent-next dev -- --env dev

# Or directly with the native startup script (sets the Docker endpoint and
# the ARM egress image):
cd services/cloud-agent-next && scripts/dev.sh --env dev
```

### GitHub Actions Deployment

This project also ships with an on-demand GitHub Action (`Deploy Cloud Agent`) located at
`.github/workflows/deploy-cloud-agent.yml`. To trigger it:

1. In GitHub, open the **Actions** tab and select **Deploy Cloud Agent**.
2. Click **Run workflow**, choose the target environment (`dev` or `prod`), and confirm.
3. The workflow checks out the repo, installs dependencies with pnpm, and runs
   `wrangler deploy --env <environment>` inside `services/cloud-agent-next/`.

Required secrets:

- `CLOUDFLARE_API_TOKEN` — must have permission to deploy the worker for the selected environment.

**Deployment drain prerequisite:** this release removes the SDK sandbox
bindings and containers. Before deploying it, stop or delete every session
still running on a retired SDK sandbox class and confirm none remain. The new
Worker has no binding to reach them, so an instance left running cannot be
stopped, inspected or reclaimed through the Worker afterwards. The historical
migrations stay unchanged; do not add a destructive `deleted_classes`
migration to force the deploy.

Cloud Agent Next owns its operational reporting projection. Deploy the reporting database migration before this worker release and provision `cloud-agent-next-report-queue` plus `cloud-agent-next-report-queue-dlq` with four-day message retention. A deployed `dev` environment requires isolated `cloud-agent-next-report-queue-dev` and `cloud-agent-next-report-queue-dlq-dev` resources with the same retention. New sessions synchronously create their reporting anchor before setup; queued run reports do not synthesize parents when an anchor is absent. The callback queue's dead-letter queue needs no separate provisioning step; see [Callback queue retention and replay](#callback-queue-retention-and-replay).

### Testing

This project uses a dual testing approach with separate configurations for unit and integration tests:

#### Unit Tests (Node.js)

Fast tests that run in Node.js with full mocking support. Use these for testing pure business logic, utilities, and functionality that doesn't require the Cloudflare Workers runtime.

```bash
# Run unit tests (src/**/*.test.ts)
pnpm --filter cloud-agent-next test

# Watch mode
pnpm --filter cloud-agent-next test:watch
```

**When to use:** Testing pure TypeScript logic, utility functions, type guards, data transformations, and any code that doesn't directly interact with Cloudflare Workers APIs (Durable Objects, queues, KV, etc.).

#### Integration Tests (Cloudflare Workers Runtime)

Tests that run in the actual Cloudflare Workers runtime via Miniflare using `@cloudflare/vitest-plugin`. These tests have access to real Durable Objects, queues, and other Workers APIs through the `cloudflare:test` module.

```bash
# Run integration tests (test/**/*.test.ts)
pnpm --filter cloud-agent-next test:integration

# Watch mode
pnpm --filter cloud-agent-next test:integration:watch

# Run both unit and integration tests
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
pnpm --filter cloud-agent-next lint:fix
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
- **Workspace Path**: `/workspace/<org>/<user>/sessions/<sessionId>` for isolated sessions, or `/workspace/<org>/<user>/worktrees/<worktreeId>` for worktree sessions
- **Branch**: `session/${sessionId}` (default) or the specified upstream branch

### GitHub Integration

- Repository preparation/cloning occurs during wrapper preparation using `src/workspace.ts` helpers. Devcontainer support and its sandbox namespace are retired. Stored devcontainer sessions cannot access that runtime.
- Branch handling:
  - **Default**: Creates isolated `session/<sessionId>` branches for each session
  - **Upstream branches**: Use `upstreamBranch` to work on existing branches (e.g., `main`, `develop`)
  - Upstream branches must exist remotely; checkout only (no automatic pull)
  - Rationale: Fetch-only approach for upstream branches provides consistent, predictable state
  - Session branches support lenient pulls and can be created fresh if not found
- Works with both public and private repositories
- After cloning, git user/email defaults to `Kilo Code Cloud <cloud@kilocode.com>`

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
