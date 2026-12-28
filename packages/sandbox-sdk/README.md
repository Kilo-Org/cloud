# @kilocode/sandbox

Use the headless SDK to create a Kilo sandbox, transfer files, run commands, and
start a chat. The SDK uses Web APIs and runs on Node.js 20+, Bun, and Cloudflare
Workers. Install it with `pnpm add @kilocode/sandbox`.

```ts
import { createClient } from '@kilocode/sandbox';

const client = createClient({ token });
const sandbox = await client.sandboxes.create({ label: 'Build workspace' });

try {
  await sandbox.files.write('input.txt', 'Example');
  const result = await sandbox.exec(['cat', 'input.txt'], {
    timeoutMs: 90_000,
    onOutput: (stream, text) => console.log(stream, text),
  });
  if (result.exitCode !== 0) throw new Error('Command failed');
} finally {
  await sandbox.delete();
}
```

The default API origin is `https://cloud-agent.kiloapps.ai`. Set `KILO_SANDBOX_URL` in Node.js
or Bun, or pass `url` directly. Pass `organizationId` to select an organization.

A single `cloud-agent-next:sandboxes.v1.use` PAT covers the full workflow in
this example. A resolver receives the requested scope for each HTTP operation.
Passive operations default to the read scope. Set `scope: sandboxScopes.use` to
prefer the use scope on operations that accept it. Configuration mutations
request the config scope.

Most operations accept `signal` and `timeoutMs`. One deadline covers sandbox
startup, polling, and the replay of a request that the API refused before
dispatch. Uploads accept text, bytes, blobs, and streams up to 10 MiB. The SDK
buffers streams before uploading so it can replay the same bytes after startup.
File and change-file downloads are limited to 10 MiB. JSON API responses are
limited to 16 MiB.

Exec retries admission with the same idempotency key. If the response stream
drops, it reads the durable JSON output page from the next output sequence. The result keeps up to 1 MiB
each of stdout and stderr. Use `onOutput` to receive all available output.
Check `truncated` and `outputGaps` to see what the returned result omits.
If polling recovers the remote exit status after a disconnect, `timedOut` is
`null` because the process record omits the timeout flag. When exec cannot
confirm admission, reuse the original idempotency key to retry the same command.
Canceling the SDK request stops the wait. Use `spawn` and the returned
process handle to signal a durable process.

Use `sandbox.terminals.create({ cols, rows })` to open an interactive login
shell, then `terminal.connect({ onData })` to attach. The connection sends input
with `write` and window sizes with `resize`. Its `closed` promise says how the
connection ended: `exited` carries the shell's exit status, `reauthenticate`
needs a new credential, `replaced` means another client attached, `not_found`
means the terminal is gone, and `disconnected` can reconnect to the same
terminal. Output written while no client is attached (the newest 64 KiB) arrives
first on the next connect. A terminal with no client for 10 minutes, or open for
24 hours, is closed.
Terminals need a WebSocket that sends request headers: Node.js 22 or later, Bun
or Deno. Pass the `webSocket` client option in another runtime.

The package installs a `kilo-sandbox` command. `kilo-sandbox ssh <sandbox-id>`
opens a shell in the sandbox in your terminal. It reads the credential from
`KILO_SANDBOX_TOKEN`, or from `--token-file` on every request, so a long session
can reconnect after you refresh the file. Pass `--org` for an organization
credential and `--terminal <id>` to attach to a terminal that is still open.

Supply a model when creating a chat or sending a message. Use
`chat.waitTurn(messageId)` to wait for a turn result. Use `chat.events`
to drain the event feed or follow it until the chat is idle. An expired cursor
raises `SandboxError` with code `cursor_expired`. Its `details.cursor` is the
server's replacement cursor. An abort or deadline error carries the cursor of
the last fully consumed page in `details.cursor`. Resuming at that cursor can
repeat events from a partially consumed page. An early iterator break returns
normally.

Use `sandbox.changes()` to list captured file revisions. Pass a file's path,
revision, and scope to `sandbox.changeFile(path, revision, { scope })`.
Environment build log cursors are numbers. Use
`client.environments.getBuild(environmentId, buildId)` to read an immutable
build record.

## Isolated repository preflight

Separately running Node.js development controllers holding a Factory workflow bearer should use
the [authenticated development connection](../../docs/kfactory-workflow-rollout.md#authenticated-development-connection)
from `@kilocode/sandbox/development`, not a `KILO_SANDBOX_URL` override or a readiness response
as proof of Sandbox service identity. The local launcher verifies transport only: with containers
disabled it cannot admit real isolated-repository preflight. This connection is opt-in; it does not
change the default client.

For an explicitly admitted development organization, call `client.sandboxes.preflight()` with
`repositoryPolicy: 'isolated-read-only'` and exactly one GitHub repository with an explicit branch. Use the same body and
organization for `client.sandboxes.create()` only after verifying that preflight echoed the expected
policy, managed provider, organization and repository. Use the returned `model` for chat requests.
Preflight does not allocate or reserve compute. When stopping a sandbox with this policy, pass
the same `idempotencyKey` to `sandbox.stop()` until it confirms the targeted allocation stopped.
See the [Sandbox v1 qualification contract](../../docs/kfactory-workflow-rollout.md#isolated-repository-sandboxes)
for supported Git operations, runtime prerequisites and fail-closed behavior.
