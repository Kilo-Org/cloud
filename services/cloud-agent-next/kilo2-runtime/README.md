# Local Kilo v2 runtime

Cloud Agent runs the pinned Kilo v2 runtime in `scripts/runtime-cli-artifact.ts`. Local development
uses the same downloaded runtime by default; there is no v1 selection.

From this Cloud service directory, start the normal local stack; the launcher publishes the verified
pin into local R2 and selects its descriptor. Startup uses `PINNED_CLIS.kilo2`
(`0.0.0-v2-141`), not a moving npm channel.

Cloud Agent enables `KILO_USE_RELEASE_CONFIG=1` for every Kilo v2 server.
Repository configuration uses `kilo.json`, `kilo.jsonc`, and `.kilo/`, not the `kilo2` names.
Global, data, and state directories retain the `kilo2` name. Saved profiles still load through
the explicit `KILO2_CONFIG` file and configured instruction and skill paths.
Cloud Agent defaults web search to Exa on every Kilo v2 runtime start, including organization
workspaces and existing workspaces when their runtime restarts. Repository config can select a
different provider with `"websearch": { "provider": "parallel" }` or turn it off with
`"websearch": false`. In personal settings, **Default (Exa)** keeps this behavior. An explicit
provider or **Off** takes precedence in new personal workspaces only. A live legacy allocation
keeps its existing behavior.

Then start this worktree's normal `cloud-agent` development stack. The development launcher
publishes the pinned v2 release into local R2 and selects its descriptor. Production configuration
is unchanged.

Native v2 history uses the sandbox's isolated `kilo2` database. The local Session
Durable Object stores native v2 messages with an explicit source version. The
Cloud Agent SDK reads v1 or v2 sources and builds the shared display model; the v1
reader remains for historical transcripts. A replacement sandbox imports native
messages from local history before accepting another prompt. V2 does not publish to
v1 session-ingest.

Run the local acceptance driver from the repository root:

```sh
E2E_ORG_ID=<organization-uuid> pnpm --filter cloud-agent-next run e2e:kilo2:local
```

The driver uses this worktree's ports and a funded local test account with membership in that organization. It uses
`kilo/fake-deterministic` through the local gateway. It records the runtime version,
wrapper hash, history reads, tools, questions, Stop recovery, native process
replacement, and sandbox replacement under `dev/logs/`.
It rejects a runtime version that differs from the Cloud Agent pin. Set
`E2E_USER_EMAIL` to a funded local user's email. The default checkout is the public
`octocat/Hello-World` repository; `E2E_GIT_URL` overrides it, or use
`E2E_GITHUB_REPO` for a token-backed checkout with a GitHub-enabled account.

The sandbox replacement step also restarts this worktree's local Worker. This
clears stopped container references in the local Containers emulator. The Worker
keeps its local Durable Object storage. The test then checks earlier message IDs
inside the replacement native database.

Recovery requires native replay data recorded by this adapter. Existing v1 history
needs a separate migration; until then, a v1 session opens without earlier messages.
A restore does not fail on incomplete history. It skips omitted rows, keeps the
newest messages within 1,000 messages and 32 MiB, and logs the gap. Standard Cloud
event-size limits also apply. This local
proof does not qualify production providers, billing, or deployment.
The native adapter returns empty todo and suggestion lists. This v2 server does
not expose matching read endpoints.

Native schemas live in `packages/session-ingest-contracts`. The wrapper bundle
uses a generated copy because its publication context contains only this service.
After changing the schemas, run `node scripts/sync-kilo2-contracts.mjs` here.
The service typecheck rejects an outdated copy.
