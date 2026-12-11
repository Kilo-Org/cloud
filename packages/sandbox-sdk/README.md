# @kilocode/sandbox

Use the headless SDK to create a Kilo sandbox, transfer files, run commands, and
start a chat. The SDK uses Web APIs and runs on Node.js 20+, Bun, and Cloudflare
Workers. The CLI entry point runs on Node.js.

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

The default API origin is `https://api.kilo.ai`. Set `KILO_SANDBOX_URL` in Node.js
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

## CLI

The package provides the `kilo-sandbox` executable for the `kilo sandbox`
command. Build it in this workspace with `pnpm --filter @kilocode/sandbox build`.

```sh
kilo-sandbox login
kilo-sandbox create --json
kilo-sandbox exec SANDBOX -- cat input.txt
kilo-sandbox chat new SANDBOX "Summarize input.txt" --model MODEL --json
kilo-sandbox chat wait CHAT MESSAGE --json
kilo-sandbox rm SANDBOX --json
```

Device login requests the use scope by default. Repeat `--scope` to request
additional grants, for example `login --scope use --scope config`.
Set `KILO_SANDBOX_TOKEN` to run commands with a PAT or a supplied access token.
Use `--org` or `KILO_SANDBOX_ORGANIZATION_ID` to select an organization.
Use `--help` or a command group such as `chat --help` to see the arguments.

`--json` writes a JSON result to stdout and errors to stderr. The events command
writes one JSON object per line. File reads return base64 in JSON mode and raw
bytes in human mode. Human exec streams stdout and stderr and returns the
command exit code. JSON exec includes the command exit code in its result.
