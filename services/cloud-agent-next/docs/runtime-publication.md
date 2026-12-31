# Runtime publication

The publisher is `pnpm runtime:publish`. Local packaging and CI use the same command.

- Local directory: `pnpm runtime:publish --out /tmp/runtime-release`.
- Local Wrangler R2: `pnpm runtime:publish --local`.
- CI: `pnpm runtime:publish --bucket "$RUNTIME_R2_BUCKET" --source-sha "$SOURCE_SHA"`.

Without `--cli` or `--cli-version`, an invocation packages two releases with one control payload:
the pinned Kilo v1 CLI and the pinned Kilo v2 CLI (`PINNED_CLIS` in `scripts/runtime-cli-artifact.ts`).
The handoff records both descriptors. `--cli` or `--cli-version` selects one explicit release instead.
Use `--cli-executable` with either flag to override that release's executable path.

Every invocation rebuilds wrapper output. Payload hashes identify the output bytes. The publisher
creates immutable objects, reads them back, and publishes the descriptor last. An exact-SHA handoff
is published only after the runtime-free base and real CLI/wrapper compatibility check pass.

Local development startup runs `--local` automatically and reads descriptor hashes from the ignored
`.wrangler/runtime-local-vars.json`. It uses local R2 at `.wrangler/state/v3`, not the remote bucket.
Restart the Worker after changing the wrapper so the local descriptors are rebuilt and selected.

## Local runtime bundles

A clean local state root can reuse verified runtime inputs without rebuilding the wrapper or
downloading a CLI. Export a verified local publication once and import it into fresh state roots:

- Export from an existing local publication:
  `pnpm runtime:bundle:export -- --bundle /tmp/runtime-bundle --sandbox-revision <revision> [--state-root <dir>]`.
  `pnpm runtime:publish --local --bundle /tmp/runtime-bundle --sandbox-revision <revision>` publishes
  and exports in one invocation.
- Import into a fresh state root:
  `pnpm runtime:bundle:import -- --bundle /tmp/runtime-bundle --state-root /tmp/fresh-state`.
- Start the Worker from an imported bundle:
  `RUNTIME_LOCAL_BUNDLE=/tmp/runtime-bundle pnpm dev -- --persist-to /tmp/fresh-state`
  (omit `--persist-to` to use the default `.wrangler/state` root), or from the repository root
  `RUNTIME_LOCAL_BUNDLE=/tmp/runtime-bundle pnpm dev:start cloud-agent`.

A bundle is local-only (`lane: local`) and records its selected `sandboxRevision` and per-harness
version metadata (`cliVersion`, observed CLI version, `wrapperVersion`, `wrapperSdkVersion`,
`protocol`) independently of any client selection. Its layout is `manifest.json`,
`releases/<descriptor-sha256>.json`, and `objects/<sha256>` payloads. Export records the current
`WRAPPER_VERSION`; pass `--wrapper-version` when exporting a state built from another wrapper
revision. Import verifies the manifest, canonical descriptors, metadata agreement, and every payload
digest and size before publishing objects and descriptors through the production immutable
publication path. It writes `<state-root>/runtime-local-vars.json` (and the default
`.wrangler/runtime-local-vars.json` for the default root) and records the bundle metadata at
`<state-root>/runtime-local-bundle.json`.

The local bundle metadata records the manifest and an explicit
`declaredDeviation` with kind `declared-local-only-packaging-deviation`, scope, and reproducibility/cost
justification. The deviation is local-only: one verified bundle is imported into fresh local
Wrangler R2 roots instead of rebuilding the wrapper and downloading pinned CLIs for each root.
Production runtime publication, descriptor and object keys, immutable stored-byte verification,
the runtime-free image, downloaded startup, production pins, and normal dev startup without
`RUNTIME_LOCAL_BUNDLE` are unchanged. The production manifest (`runtime-targets.json`) and release
descriptors are not modified by bundle import. The import command prints the same deviation record
with its sanitized state summary.

`pnpm runtime:bundle:check -- --bundle /tmp/runtime-bundle` verifies the production path without a
running stack, signed-in client, fixture provider, fixture auth or handoff, direct account/profile
writes, minted token, `NEXTAUTH_SECRET`, `E2E_ACCESS_*`, shared cookies, `skipBalanceCheck`, custom
runtime endpoint, or production behavior branch. It imports the bundle into two fresh temporary
local Wrangler R2 roots and verifies existing descriptor/object keys and stored bytes (including
payload sizes and digests) with `publishImmutableObject` and `verifyStoredRuntime`, loader descriptor
identity and artifact sizes through `loadRuntimeRelease` and `loadFreshAllocationRelease`, downloaded
runtime-free startup selection for the supported providers and harnesses, and production bootstrap
rendering. It validates production target-catalog defaults, checks that both roots match, removes its
owned temporary workspace and roots, and prints sanitized evidence including the declared packaging
deviation. The authenticated metered
turn and owned sandbox teardown are separate isolated-environment acceptance owned by #440; this
check establishes local packaging only.

`Dockerfile.containers.runtime-free` contains generic tools and the initial entrypoint. It has no
Kilo CLI, wrapper, supervisor or credential helper. Its input identity covers the runtime ABI, Dockerfile and
`linux/amd64`. The recipe has no COPY or ADD inputs. Adding one requires extending the declared
context inputs and their hashes first. CLI, wrapper and Worker changes do not change this identity.
A base recipe change creates a new immutable registry digest. A cached digest is pulled and verified.
Upstream package updates require an explicit recipe change; the publisher does not refresh a cached base.

Retained objects use these keys in the private runtime bucket:

- `runtime-artifacts/v1/objects/<sha256>`: compressed payloads.
- `runtime-artifacts/v1/releases/<sha256>.json`: release descriptors.
- `runtime-artifacts/v1/bases/<input-id>.json`: immutable base references.
- `runtime-artifacts/v1/handoffs/<source-sha>.json`: source, base, descriptor, compatibility and payload references.
- `runtime-artifacts/v1/sources/cli-linux-x64-baseline-<version>-<sha256>.tgz`: the verified pinned CLI
  tarball. Publication downloads it from npm only when this object is missing, and accepts a cached copy
  only when it matches the pinned SHA-256. A version bump with a stale digest misses the cache and fails
  the registry check.

Transfers retry bounded transport failures, including timeouts while a body is streaming. Definitive
answers, such as a missing bucket or a 404 from the registry, fail without retrying.

The Worker configuration contains the descriptor's 64-character SHA-256 in
`RUNTIME_RELEASE_DESCRIPTOR`. The Worker reads the full descriptor through its private R2 binding
and verifies its size and hash before use. This keeps the configuration below
[Cloudflare's 5 KB variable limit](https://developers.cloudflare.com/workers/platform/limits/#environment-variables).
Existing allocations with inline descriptors remain supported.

Branch changes and deletion do not remove these objects. This stack adds no garbage collection.

The separate publication workflow validates the repository, CI workflow identity, run event, main
branch, successful conclusion and exact SHA through GitHub metadata before it receives write credentials.
It checks out that SHA and installs only the publisher and wrapper dependency graphs. PR, fork, merge-group and failed CI runs cannot publish. Publication serializes
retries of the same SHA. Different SHAs publish concurrently, independently of deployment.
Concurrent base builds retain the first verified digest for their shared input identity.
Each publisher verifies that retained digest before use. A Worker-only SHA still creates its own handoff.

Publication requires these approved and provisioned resources:

- A private runtime R2 bucket, separate from session storage. Keep public access disabled.
- Repository variables `CLOUD_AGENT_RUNTIME_ACCOUNT_ID` and `CLOUD_AGENT_RUNTIME_BUCKET`.
- Environment `cloud-agent-runtime-publication`, with a deployment branch policy restricted to `main`.
- Repository secrets `CLOUD_AGENT_RUNTIME_R2_ACCESS_KEY_ID` and
  `CLOUD_AGENT_RUNTIME_R2_SECRET_ACCESS_KEY`, with bucket-scoped object read/write permission.
  The publisher performs no deletes. Publication and deployment use the same pair.
- Repository secret `CLOUDFLARE_API_TOKEN` with permission to push to the selected account's container
  registry. The publisher reuses the existing deploy token.

The admission job reads `runtime-targets.json` through the GitHub API for the exact source SHA and
requires downloaded/runtime-free for every target. Preinstalled and all-in-one selections are rejected.
Every eligible successful main-push CI run publishes its exact-SHA handoff, even without runtime changes.
The publisher reuses a verified cached base when its inputs have not changed.

A manual `workflow_dispatch` run accepts an exact main SHA and requires a successful trusted CI push
run for that SHA. A manual run publishes whatever the catalog contains.
The admission checkout and the publication environment are restricted to `main`.

Publication does not change startup selection; the catalog does. Publication does not provision
credentials or deploy the Worker.

`runtime-targets.json` owns target mode/image selection. See [runtime-rollout.md](runtime-rollout.md)
for rendering, isolated qualification and rollback.

Deployment preparation uses the exact checked-out SHA. Eligible main CI runs publish through one queue
across SHAs; each publisher writes only its own handoff. Cloud Agent Worker jobs have a 90-minute
timeout. Up to 70 minutes of that is available for handoff waiting, leaving 20 minutes for job setup
and deployment. The STS path runs the wait and validation tooling from the workflow revision,
against the selected SHA's source. It waits up to 65 minutes for the publisher before minting runtime
credentials, then checks R2 even if the publisher is still active. Both waits share the same
70-minute deadline. Once it has temporary credentials, it polls for at most 40 minutes and finishes
credentialed preparation within 55 minutes. That reserves 15 minutes for artifact and registry
validation if polling uses its full budget.

Preparation follows the exact publisher while it is queued or running, including a rerun. When it
finishes, preparation checks R2 before failing: a run may have written the handoff before it stopped.
If no handoff exists, the error includes the run links and exact-SHA `workflow_dispatch` command.
If no publisher has started, preparation gives a successful main CI run ten minutes to trigger one.
If GitHub status is unavailable, preparation checks R2 within the same budget. The handoff, source
identity, base inputs, and target configuration must all verify before Wrangler runs. Registry
credentials stay in a temporary Docker configuration, which the command removes on exit.

The Worker deployment matrix does not cancel unrelated jobs when one target fails.

The deployment selector can choose an earlier successful CI commit. A checkout that predates both
runtime preparation and its target catalog keeps the ordinary preinstalled deployment path. A present
catalog still requires preparation, so a missing current script cannot bypass the deployment checks.
