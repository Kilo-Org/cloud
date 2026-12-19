# Contributing — macOS Local Development Setup

This guide walks you through setting up the Kilo Code monorepo for local development on macOS.

## Prerequisites

You need the following system-level tools installed before proceeding. If you already have any of these, skip the relevant step.

### Xcode Command Line Tools

```bash
xcode-select --install
```

### Homebrew

Install from https://brew.sh or from the [GitHub releases](https://github.com/Homebrew/brew/releases/).

If Homebrew isn't on your `PATH` yet:

```bash
echo 'export PATH=/opt/homebrew/bin:$PATH' >> ~/.zshrc
source ~/.zshrc
```

### Git and Git LFS

```bash
brew install git git-lfs
git lfs install --skip-repo
```

The `--skip-repo` flag avoids conflicts with the project's Husky hooks. Git LFS is used for large binary files (videos).

### Node.js 24.24.0 (via nvm)

The project requires Node.js 24.24.0 locally (see `.nvmrc`) and accepts any Node.js 24.x runtime in `package.json` `engines`.

```bash
brew install nvm
mkdir -p ~/.nvm
```

Add the following to your `~/.zshrc`:

```bash
# nvm (Node Version Manager)
export NVM_DIR="$HOME/.nvm"
[ -s "/opt/homebrew/opt/nvm/nvm.sh" ] && \. "/opt/homebrew/opt/nvm/nvm.sh"
[ -s "/opt/homebrew/opt/nvm/etc/bash_completion.d/nvm" ] && \. "/opt/homebrew/opt/nvm/etc/bash_completion.d/nvm"
```

Then reload your shell:

```bash
source ~/.zshrc
```

### pnpm

The project uses [pnpm](https://pnpm.io/) as its package manager. Use Corepack so the active pnpm version matches the version pinned in `package.json` (`packageManager`).

```bash
corepack enable
corepack install
```

### Bun 1.4.4 (Cloud Agent development)

Cloud Agent wrapper builds require exactly Bun 1.4.4, matching
`RUNTIME_DISTRIBUTION.bun` in
`services/cloud-agent-next/src/shared/runtime-distribution.ts`. The service's
`dev` and `start` scripts and deployment CI build the wrapper automatically.

Install or switch to this version using the
[official installer](https://bun.com/docs/installation#installing-older-versions),
then verify the version:

```bash
curl -fsSL https://bun.com/install | bash -s "bun-v1.4.4"
bun --version
```

### Docker

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) either from the website or via Homebrew:

```bash
brew install --cask docker
```

**Important:** Open Docker Desktop at least once after installation — it configures the CLI tools needed for `docker compose`.

### Stripe CLI (optional, for payment testing)

Install it only to [test Stripe webhooks](#stripe-webhook-testing). The default local stack does not run the forwarder.

```bash
brew install stripe/stripe-cli/stripe
```

## Project Setup

### 1. Clone the repository

```bash
git clone git@github.com:Kilo-Org/cloud.git
cd cloud
nvm install
nvm use
```

### 2. Install dependencies and pull LFS assets

```bash
pnpm install
git lfs pull
```

### 3. Set up environment variables

#### a. Generate local configuration

Run the setup command from the repository root:

```bash
pnpm dev:setup-env
```

This writes `.env.local` from `.env.local.example` without prompts, a Vercel account,
or `vercel env pull`. It uses loopback Postgres and Redis, and derives stable
signing and encryption keys from a private seed generated for this worktree.
The command leaves an existing file untouched.
To replace a legacy file, move it aside first. Keep both files out of Git.

Use [fake login](#fake-login-local-authentication) without provider credentials.
Start `pnpm dev:start fake-llm` when you also need a local model.
For an integration such as GitHub OAuth, OpenAI, Stripe, or
Mailgun, add only that integration's sandbox credentials to your `.env.local`. Obtain them
from the provider or an approved Infisical entry. Never use production credentials
in the local stack. After editing the file, run `pnpm dev:env -y` for the services that need the
changes and restart them. For a custom web origin, set `NEXTAUTH_URL` and `APP_URL_OVERRIDE`
to the same origin in `.env.local`.

The local stack generates its own credential-envelope keypairs. The Web app
receives only the public keys and key IDs. Git Token Service reads the private
keys from its local STS bundle, not from `.env.local` or the local Secrets Store.
Existing credentials encrypted with keys from the old setup need to be
reconnected in the local stack.

#### b. Add or rotate a production secret

STS-backed secrets live in Infisical Cloud EU, project `kilo`: add or rotate the value in
`/workloads/<workload>` (for example `/workloads/web`), or in `/shared` when several workloads
read it; a GitHub Actions workload uses `/ci/<workload>`. Granting the name is not enough on its
own: add it to the target environment's `secrets:` in `services/sts/policy/<workload>.yaml`, enroll
it in the workload's runtime (for Web, `apps/web/src/runtime-secrets.ts` installs the list
in `apps/web/src/production-secret-names.ts`), and use
an STS-backed read path. A credential that has not been migrated
stays where its reader reads it; non-secret configuration may still be set on the Vercel project.
Never commit a secret value to a dotenv file. See
[`services/sts/README.md`](services/sts/README.md) for the folder and grant rules.

#### c. Wire the internal Factory PoC

Use the dedicated Neon and Private Blob stores in `kilocode-app` Production only.
Leave `FACTORY_ENABLED` unset until provisioning is complete. Do not connect the
Neon integration to the app or change `POSTGRES_URL`.

1. In the dedicated Neon project, create a database named `factory` and a login
   role `factory_app` with no owner or administrative role membership. Keep the
   direct owner connection for this database in Infisical. Supply it to the
   operator shell as `FACTORY_MIGRATION_DATABASE_URL` and run:

   ```bash
   pnpm --filter web factory:migrate --apply
   ```

2. As the Factory database owner, give the app role only the runtime grants:

   ```sql
   REVOKE CONNECT ON DATABASE factory FROM PUBLIC;
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   GRANT CONNECT ON DATABASE factory TO factory_app;
   GRANT USAGE ON SCHEMA factory TO factory_app;
   GRANT SELECT ON factory.access_grants TO factory_app;
   GRANT INSERT ON factory.journal TO factory_app;
   GRANT SELECT, INSERT ON factory.attempt_instructions TO factory_app;
   GRANT SELECT, INSERT, DELETE ON factory.instruction_versions TO factory_app;
   GRANT UPDATE (state) ON factory.instruction_versions TO factory_app;
   ```

   Put the pooled TLS connection for `factory_app` in Infisical Cloud EU, project
   `kilo`, production `/workloads/web`, as `FACTORY_DATABASE_URL`. The production
   Web STS policy must include the name. Never deploy the owner URL.
3. In the private store's **Projects** tab, connect it to `kilocode-app` for
   **Production only**. Use the `FACTORY_BLOB` prefix and leave the static
   read-write token unchecked. Confirm `FACTORY_BLOB_STORE_ID` is set for
   Production. Do not provide a static token or put either store in previews,
   Development, or the AI gateway.
4. In the operator shell with the Factory owner credential, use the exact Kilo
   account IDs. The grant command checks both accounts through the existing
   script database configuration (`POSTGRES_SCRIPT_URL`); it does not write there.

   ```bash
   pnpm --filter web script:run factory access grant '<user-id>' '<operator-id>'
   pnpm --filter web script:run factory access revoke '<user-id>' '<operator-id>'
   ```

5. Set `FACTORY_ENABLED=true` in `kilocode-app` Production and redeploy. Verify
   an enrolled account can open `/factory` and an unenrolled account cannot.
   Unset the switch and redeploy to turn off new Factory browser access. This
   slice does not start any dispatch or create any instruction content in the UI.

### 4. Prepare the database

The project uses PostgreSQL 18 with pgvector, running via Docker. Prepare the local database with:

```bash
pnpm test:db
```

Despite its name, this command prepares the local development database; it does not run tests. It synchronizes infrastructure environment files for the current worktree's port offset, starts PostgreSQL, waits for it to be ready, and runs migrations.

PostgreSQL uses host port 5432 plus the resolved port offset, with these default credentials:

- User: `postgres`
- Password: `postgres`
- Database: `postgres`

A worktree with a port offset runs its own container on its own port; see [Multi-worktree support](#multi-worktree-support).

Re-run `pnpm test:db` every time you pull new migrations from the repository.

If you want to fully reset the local dev database first, use:

```bash
pnpm dev:db:reset
pnpm drizzle migrate
```

The reset empties the database that `POSTGRES_SCRIPT_URL` names, because it runs as a script.
The `pnpm drizzle migrate` step re-creates the schema on the database that `POSTGRES_URL` names.
Both must name the same database for the pair to work, and the reset refuses to run when they
disagree. `pnpm dev:setup-env` and `pnpm dev:infra-env` write the same local database to both.

To smoke-test that migrations still bootstrap correctly from a fresh empty database, run:

```bash
pnpm drizzle:verify-bootstrap
```

### 5. Start the development server

```bash
pnpm dev:start
```

This generates the local environment files and launches the Next.js app and local infrastructure in tmux. It prepares and migrates the separate local UTS identity database; run `pnpm test:db` separately for the application database.
It also starts `git-token-service`, because every code-review read and write resolves the caller's GitHub, GitLab or Bitbucket credential through that Worker; without it the web app reports a connected provider while the review inbox and overview fail as a service outage.
Port offset selection is automatic by default, keeping secondary worktrees from colliding with the root checkout. This setup order assumes no port conflicts; if startup selects a different offset, run `pnpm test:db` again in another terminal in the same worktree.
Run `pnpm dev:status` to get the web app's port.

#### Local identity stack

The local STS broker, UTS issuer and revocation feed listen on `localhost:8825`,
`localhost:8800` and `localhost:8801`. The synthetic manager listens on port `8826`.
Session Ingest uses `localhost:8821` so it can run alongside the UTS issuer.
These identity ports are fixed, even when the application and its service ports
use an offset. Stop another local identity stack before starting a different
worktree. Do not point a local client at a hosted issuer to resolve a port conflict.

The Workers that use this stack run from generated dev-only profiles. The
profiles bind the exact workload name and use the local feeds instead of hosted
keys or legacy bearer credentials. Their synthetic secret values and the file-based
local workload identities stay in the worktree's private `.wrangler/dev-auth`
directory. Do not copy values from a hosted secret store into this directory.

For the separately started Factory Worker, see the [local Factory STS handoff](docs/factory-workflow-rollout.md#local-factory-sts-handoff).

For an isolated identity smoke test, bring up the local stack with offset zero
and Event Service selected, and migrate the application database. Seed the same
synthetic account that the identity stack provisioned:

```sql
INSERT INTO kilocode_users
  (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id)
VALUES ('dev:uts-local', 'local-developer@example.test', 'Local Developer', '', '')
ON CONFLICT DO NOTHING;
```

Then run `pnpm exec tsx services/uts/scripts/dev-stack-proof.ts`. This checks a
scoped STS account read, an OAuth code and device-proof exchange, and the resulting
Event Service ticket. It also checks that the local stack refuses a hosted issuer,
the old test bearer and the raw-signing route. Run the smoke test on an isolated
machine with outbound network access blocked.

#### Production-mode web server for server Sentry QA

`next dev` returns from `initServerSentry` before it registers `beforeSend`, so the
server Sentry policy can only be exercised by a production-mode server
(`next build` and `next start`). The same local stack then serves the interactive
UTS browser session when the server opts in with `STS_LOCAL_IDENTITY_ENABLED=true`:
the flag lets a non-development process present the loopback workload identity in
`.wrangler/dev-auth`, and it never applies with `VERCEL` set or for another issuer.
Point `NEXT_PUBLIC_SENTRY_DSN` at a local envelope sink to read the envelopes that
`beforeSend` keeps; a dropped event sends none.

1. Start the local stack with the UTS browser sign-in selected on the development
   server. The development server otherwise signs in through the retired NextAuth
   path, which does not create the interactive UTS session. The UTS browser cookies
   belong to `localhost` and work on every `localhost` port later:

   ```bash
   printf 'UTS_BROWSER_SESSIONS=on\nEMAIL_SIGNUPS_ENABLED=true\n' >> apps/web/.env.development.local
   pnpm dev:start
   ```

   `EMAIL_SIGNUPS_ENABLED=true` is needed only for a new address; local email
   sign-up is off by default.

   Open `http://localhost:<web port>/users/sign_in?uts=1&callbackPath=/` and sign
   in at the local UTS. A new address gets the create card, which makes the local
   account. The local UTS records the sign-in email instead of sending it; read the
   newest message with its link and code:

   ```bash
   curl -H "Authorization: Bearer $(cat .wrangler/dev-auth/uts.fixture-handoff)" \
     'http://localhost:8800/__dev/mail?to=<address>'
   ```

   After the redirect, `GET /api/auth/uts/session` on the development server answers
   `{"status":"signed_in","family":"uts",...}`.

   The local UTS resolves the Web sign-in at `http://localhost:3000`. A worktree
   whose web port is different needs that loopback origin; forward it while the
   development stack signs in, for example `127.0.0.1:3000` to the reported web
   port.

2. Start an envelope sink in another terminal. It answers every Sentry request and
   prints the envelope body:

   ```js
   // sentry-envelope-sink.mjs
   import { createServer } from 'node:http';

   createServer((request, response) => {
     const chunks = [];
     request.on('data', chunk => chunks.push(chunk));
     request.on('end', () => {
       console.log(`--- ${request.method} ${request.url}\n${Buffer.concat(chunks).toString('utf8')}`);
       response.writeHead(200, { 'content-type': 'application/json' });
       response.end('{"id":"local-envelope"}');
     });
   }).listen(9000, '127.0.0.1');
   ```

   ```bash
   node sentry-envelope-sink.mjs
   ```

3. Stop the development stack, then build with the sink's DSN. Next inlines
   `NEXT_PUBLIC_SENTRY_DSN` at build time, so the build must carry it. A production
   build also needs a non-empty `NEXT_PUBLIC_POSTHOG_KEY`, because the PostHog
   client is constructed outside development, and the two client service URLs from
   `apps/web/.env.development.local`, which development loads but a production
   build does not. Copy those two values from the file; the example below shows a
   zero-offset stack:

   ```bash
   pnpm dev:stop
   NEXT_PUBLIC_SENTRY_DSN=http://local@127.0.0.1:9000/1 \
     NEXT_PUBLIC_POSTHOG_KEY=phc_local_qa_build \
     NEXT_PUBLIC_KILO_CHAT_URL=http://localhost:8808 \
     NEXT_PUBLIC_EVENT_SERVICE_URL=ws://localhost:8809 \
     pnpm --filter web build
   ```

4. Start only the identity stack and the app's infrastructure, then the production
   server. `pnpm dev:start` created the `.env.local` symlink in `apps/web` that
   `next start` loads. Keep the PostHog placeholder, which the server also reads
   when it builds that client:

   ```bash
   KILO_PORT_OFFSET=auto pnpm dev:start local-auth postgres redis redis-http
   cd apps/web
   env STS_URL=http://localhost:8825 \
     UTS_BROWSER_SESSIONS=on \
     STS_LOCAL_IDENTITY_ENABLED=true \
     STS_LOCAL_IDENTITY_FILE=../../.wrangler/dev-auth/web.identity \
     STS_LOCAL_WORKLOAD=web \
     NEXT_PUBLIC_POSTHOG_KEY=phc_local_qa_build \
     APP_URL_OVERRIDE=http://localhost:3001 \
     pnpm exec next start -p 3001
   ```

   `APP_URL_OVERRIDE` names this local origin. Without it a production process
   takes the hosted app URL, selects the `__Host-` cookie names, and refuses the
   development server's unprefixed browser cookies.

5. Send the cookies from step 1 to the production server and read the session:

   ```bash
   curl -s -b '<cookie header from the development browser>' \
     http://localhost:3001/api/auth/uts/session
   ```

   The answer is `{"status":"signed_in","family":"uts",...}`. Without the flag the
   same request answers 503 `{"status":"unavailable"}` before any UTS or STS
   request, and the STS and UTS logs receive none.

6. Exercise the flow and read the sink. An event kept by `beforeSend` prints its
   envelope; a dropped event prints nothing.

Restore the development server with `pnpm dev:stop` and `pnpm dev:start` when the
production server is no longer needed.

To stop all services:

```bash
pnpm dev:stop
```

## Verifying Your Setup

Run the root test script to confirm everything is working:

```bash
pnpm test
```

This runs the web, web environment, and local development-tool tests. They
should pass against the local PostgreSQL database.

### CLI session storage verification

After migrating the local database, run the session-copy and account-cleanup
regressions with:

```bash
pnpm --filter web exec jest --runInBand src/routers/cli-sessions-router.test.ts src/lib/r2/cli-sessions.test.ts src/lib/user/deletion-queue/handlers/cli-v1.test.ts
```

Share publication refreshes a stable link with the current session snapshot.
The blob URL columns identify the current copy folder. `pending_copy_ids`
records folders awaiting deletion; later publication and deletion lifecycle
calls retry that work before admitting another copy. Publication copies the
blobs first and then writes the row in a short transaction, runs one copy at a
time per account in an instance, and a fork of a shared link attaches its copy
only while the link still points at the folder that was copied, copying again
when it does not. Deleting a link records its folders in `pending_copy_ids`,
deletes those objects, and removes the row only once no publication recorded a
newer folder.

For migration verification, run `pnpm drizzle:verify-bootstrap` to apply the
complete chain to a disposable empty database. Also verify an upgrade from the
base branch's migration chain with existing session and share rows: `is_fork`
is backfilled from `forked_from`, `pending_copy_ids` defaults to an empty list,
and `IDX_shared_cli_sessions_kilo_user_id` must be valid after the concurrent
index build. Run `pnpm drizzle check` and `pnpm drizzle generate` to confirm the
journal and schema agree after synchronizing the branch with `main`.


### Credit expiration checks

Single-account expiration locks the primary account before reading its credit transactions.
It returns current usage, acquired credits, and the next expiration.
Balance callers use these fields together.
Closure checks follow the unique original-transaction link.
The canonical database reconciler remains unconditional by default.
Lazy balance checks opt into `onlyIfDue`.
Forced checks pass `{ force: true }`, including checks with no expiration hint.

Use synthetic accounts and a local PostgreSQL database for expiration checks.

```bash
pnpm test:db
pnpm --filter web exec env NODE_ENV=test jest --runInBand \
  ../../packages/web-shared/src/lib/creditExpiration.test.ts \
  ../../packages/web-shared/src/lib/creditExpirationOrg.test.ts \
  ../../packages/web-shared/src/lib/creditExpiration.concurrent.test.ts \
  ../../packages/web-shared/src/lib/paidCreditAccounting.test.ts \
  ../../packages/web-shared/src/lib/balance-funding.test.ts \
  ../../packages/web-shared/src/lib/creditAdjustments.test.ts \
  ../../packages/web-shared/src/lib/organizations/organization-usage.test.ts \
  src/tests/profile-balance.test.ts \
  src/lib/recomputeNextCreditExpiration.test.ts \
  src/routers/organizations/organization-router.test.ts
```

### Native build artifacts

Native build tooling verifies artifact provenance before installation or build reuse.
Installation accepts successful, completed native workflow runs from the repository itself.
Push builds must originate from the default branch.
Manual builds must match the consumer commit, or `GITHUB_SHA` when the gate runs in CI.
Pull-request artifacts do not qualify for installation.
The pull-request gate can reuse a successful artifact from that same pull request and head repository.
Trusted push and manual artifacts remain available for gate reuse.
Pull-request artifact reuse requires a recorded pull-request association.
Fork runs without that association require a fresh build.

The native fingerprint includes the artifact trust revision.
This revision changes remote artifact names and local cache keys.
Each platform requires a fresh trusted build after this change.
Existing worktrees must receive the tooling update before they use remote artifacts.

Require a remote iOS build without permitting a local compilation fallback:

```bash
KILO_REMOTE_NATIVE=required pnpm dev:mobile:ios build <udid>
```

### iOS app actions

App Intents and the session entity compile in the app target, not the static Expo pod.
Their Swift sources live in `apps/mobile/modules/kilo-app-actions/ios/AppIntents`.
The prebuild plugin copies those sources into the app and adds them to its existing Sources phase.
The pod keeps the catalog and dispatcher; the app delegate installs the typed visible-session publisher before React starts.
The podspec excludes the app-target sources, so each declaration compiles once.

### Mobile PR review entry

The PR review entry screen keeps the account picker beside the title.
Recent reviews use separate cards with wrapping titles and repository details.
Long-press a recent card to open its removal confirmation; failed reviews retain Retry.
Screen readers expose the same Remove action without requiring the gesture.

Use an isolated backend, a loopback mobile API URL, and `SKIP_STRIPE_API=true` for the native fixture:

```bash
pnpm dev:seed app:mobile-pr-entry
```

Sign in with the returned fake account, then open its `deepLink`.
The fixture seeds local recent reviews and renders the real entry screen.
The seed provides short and long organization names without connecting providers.
Use `emptyDeepLink` for empty history.
The fixture requires a development build and refuses non-loopback API URLs or accounts outside the reserved example domain.
Keep optional analytics off and avoid billing surfaces; the seed creates no Stripe customer.

### Mobile Profile credits

Balance reads preserve the expiry note and purchase action across loading, failed, and ready states.
The failed state shows a localized retry action with a complete spoken failure label.
The note remains readable to screen readers without intercepting the retry touch area.
Balance and expiry amounts stay masked until the stored privacy preference loads.

An empty credit block list shows no expiring credits, not an error.

## Common Development Commands

| Command | Description |
|---|---|
| `KILO_PORT_OFFSET=auto pnpm dev:start` | Start all local services in a tmux dashboard with worktree-safe ports |
| `pnpm dev:start agents cloud-agent-public-tunnels` | Same as `dev:start agents`, plus Cloudflare quick tunnels for sandbox-facing Worker/Next/session-ingest/MCP URLs |
| `pnpm dev:check:cloud-agent` | With the `cloud-agent` stack running, complete a fake-model cold and warm turn, load the transcript in a browser, and check the browser relay in two browsers. Screenshots go to `.e2e-evidence/cloud-agent-check` |
| `pnpm dev:restart ai-gateway` | Restart the AI gateway app (`apps/ai-gateway`, port 3010 plus the port offset). Every `dev:start` runs it, because the web app rewrites its AI gateway routes to it |
| `pnpm dev:stop` | Stop the tmux session and all services |
| `pnpm dev:env` | Sync `.dev.vars` files from `.env.local` (see [Worker `.dev.vars` setup](#worker-dev-vars-setup)) |
| `pnpm dev:env --missing-secrets-only` | Sync env files and create missing local Secrets Store entries without refreshing existing secrets |
| `pnpm test` | Run web, web environment, and local development-tool tests |
| `pnpm typecheck` | Run the TypeScript type checker |
| `pnpm lint` | Lint all source files |
| `pnpm format` | Format all supported files with oxfmt |
| `pnpm format:changed` | Format only files changed since `main` |
| `pnpm validate` | Run the shared chain: typecheck, lint, test, then the dependency cycle check |
| `pnpm drizzle migrate` | Apply pending database migrations |
| `pnpm drizzle generate` | Generate a new migration after schema changes |
| `pnpm drizzle:verify-bootstrap` | Create a temporary empty database and verify `pnpm drizzle migrate` bootstraps it cleanly |
| `pnpm dev:db:reset` | Drop all app-owned schemas in the local dev database, recreate `public`, and leave the DB truly empty before re-migrating |
| `pnpm --filter web stripe` | Start Stripe webhook forwarding to localhost |
| `pnpm test:e2e` | Run Playwright end-to-end tests |
| `pnpm dev:pixel-diff --before <png> --after <png> --out <new-dir>` | Compare existing proof screenshots without uploading them |

The local secret manager and STS read `dev/local/auth/workloads.json` when they start. After that
file changes on a running stack, run `pnpm dev:stop` and `pnpm dev:start` again; restarting one
consumer worker alone keeps the old secret inventory.

## Browser pixel proof

Use your existing web Playwright probe to reach the same settled state on base and head.
The comparison command takes its PNG output. It does not start a browser or sign in.
Keep the browser build, viewport, device scale, theme, fixture data, and screenshot coordinates fixed.
Use the full viewport or the same fixed clip on both revisions, not independently sized element crops.
Wait for the expected content and fonts before capture. Keep development overlays out of both frames.
Capture one revision twice to check that the chosen state is stable.

After the probe asserts that the expected state is visible, capture the viewport or a fixed clip:

```ts
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: outputPath, animations: 'disabled', caret: 'hide' });
```

Keep both PNGs outside the checkout. Use fixture data, not a real account.

```sh
pnpm dev:pixel-diff --before /tmp/proof/base.png --after /tmp/proof/head.png \
  --out /tmp/proof/compare
```

Read `pixel-diff.json` for counts and boxes in physical pixels.
The output keeps `comparison.png` and adds `focus.png` when a focus crop helps.
An inconclusive result does not establish an unchanged screen.
The comparison adds visual evidence; keep the Playwright assertions for behavior.

For the extension, capture the signed-out side panel once per unpacked Chrome build:

```sh
pnpm --filter kilo-extension capture:sidepanel-proof \
  --extension /tmp/proof/base-build --out /tmp/proof/base-panel.png
pnpm --filter kilo-extension capture:sidepanel-proof \
  --extension /tmp/proof/head-build --out /tmp/proof/head-panel.png
pnpm dev:pixel-diff --before /tmp/proof/base-panel.png --after /tmp/proof/head-panel.png \
  --out /tmp/proof/extension-compare --scale 2
```

Use fixture builds and the same Chromium executable for both captures.
Give each capture a new `--out` path, including a repeat of the same build.
Set `EXTENSION_E2E_EXECUTABLE_PATH` if you need to select that executable.
This captures the extension document, not browser-owned dialogs or other browser controls.

## Git Workflow

- Direct commits to `main` are blocked by a git hook. Always work on a feature branch.

## Stripe Webhook Testing

To test Stripe integration locally:

1. Set `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` to Stripe test keys and set `SKIP_STRIPE_API=false` in `.env.local`.
2. Install the Stripe CLI and run `stripe login` for the test account.
3. Start local development: `pnpm dev:start`
4. The dev launcher starts the webhook forwarder and writes `STRIPE_WEBHOOK_SECRET` to `apps/web/.env.development.local`.

If the Stripe CLI is not installed, `pnpm dev:start` skips webhook forwarding. To run only the webhook forwarder manually, use `pnpm --filter web stripe`.

## Database Schema Changes

1. Edit the schema in `packages/db/src/schema.ts`
2. Generate a migration: `pnpm drizzle generate`
3. Apply it: `pnpm drizzle migrate`

## Nix Alternative

If you prefer [Nix](https://nixos.org/), the project includes a `flake.nix` with a dev shell that provides all required tools. With [direnv](https://direnv.net/) installed, the `.envrc` file will automatically activate the Nix environment when you enter the project directory.

## Fake Login (Local Authentication)

In local development, you can sign in without real OAuth by navigating to:

```
http://localhost:<port>/users/sign_in?fakeUser=<email>&callbackPath=<path>
```

Use the port reported by `pnpm dev:status`. This creates a local-only user with the `@@fake@@` hosted domain. Set `callbackPath` to go directly to a page after login:

```
http://localhost:<port>/users/sign_in?fakeUser=someone@example.com&callbackPath=/profile
```

### Admin access

Some features (e.g., admin panels) are only visible to users with `is_admin = true`.

- **Real OAuth:** new `@kilocode.ai` signups are never automatically made admins. An existing
  qualifying `@kilocode.ai` admin must grant access explicitly from `/admin/admins`.
- **Fake login:** emails must end in `@admin.example.com` to get admin access automatically at
  signup. This bootstrap only applies in environments where fake login is enabled; note that a
  fake-login `someone@kilocode.ai` user does not qualify for production-domain admin grants
  because its hosted domain is `@@fake@@`, not `kilocode.ai`.

To sign in as a fake admin:

```
http://localhost:<port>/users/sign_in?fakeUser=yourname@admin.example.com&callbackPath=/admin
```

A non-`@admin.example.com` email (e.g., `someone@kilocode.ai`) used via fake login will **not** be an admin, because the fake-login provider sets `hosted_domain` to `@@fake@@`, not `kilocode.ai`.

## Organizations & Enterprise Trials

New organizations start with a 30-day enterprise trial. After expiry, the UI progressively locks down: first a soft lock (read-only with dismiss option), then a hard lock (no access without subscribing). This can be inconvenient in local development.

### Using the built-in dev organization

The easiest approach is to use the pre-configured dev organization. While signed in, run the following in the browser console (the endpoint is POST-only):

```js
fetch('/api/dev/create-kilocode-org', { method: 'POST' })
  .then(r => r.json())
  .then(console.log);
```

This creates a "Kilocode Local" org (`id: 00000000-0000-0000-0000-000000000000`) with:

- `plan: 'enterprise'`
- `require_seats: false` — bypasses all trial/subscription checks
- `free_trial_end_at: '9999-12-31'` — effectively never expires

### Making any organization never expire

If you've already created an organization and want to prevent its trial from expiring, you have two options:

**Option A: Set `require_seats` to `false` in the database**

This is the most reliable bypass — it short-circuits all trial enforcement (server-side middleware, client-side UI, and login redirects):

```sql
UPDATE organizations SET require_seats = false WHERE id = '<your-org-id>';
```

**Option B: Use the admin panel**

1. Sign in as a fake admin (`yourname@admin.example.com`)
2. Open the admin panel from the account dropdown in the top-right corner
3. Find your organization and either:
   - Set `free_trial_end_at` to a far-future date
   - Toggle on `suppress_trial_messaging` (hides all trial UI)

### How trial enforcement works

Trial status is checked at three layers:

| Layer | Mechanism | Bypassed by `require_seats = false` |
|---|---|---|
| tRPC mutations | `requireActiveSubscriptionOrTrial()` middleware throws `FORBIDDEN` on hard expiry | Yes |
| Login redirect | `isOrganizationHardLocked()` redirects to `/profile` | Yes |
| Client UI | `OrganizationTrialWrapper` shows banners and lock dialogs | Yes |

### Test organizations with various trial states

A script creates 6 organizations with different trial states for UI testing:

```bash
pnpm --filter web script:run db create-trial-test-orgs yourname@admin.example.com
```

## Cloudflare Workers & AI Inference

The application consists of the Next.js app plus several Cloudflare Worker services (see `pnpm-workspace.yaml`). In local development, most day-to-day work only requires the Next.js app and PostgreSQL — workers are started individually as needed.

### AI / model inference

AI inference works locally without any extra services. The Next.js app includes an OpenRouter proxy route (`/api/openrouter/[...path]`) that calls real AI providers using API keys from `.env.local`. There are no mocks or local stubs — all inference hits real APIs (OpenRouter, OpenAI, Anthropic, Mistral, etc.).

### Sign in with ChatGPT usage limits

The gateway records plan limits on the connection that serves the request.
The personal, organization-member, and shared-services settings cards show the recorded notice.

- Consumer limits retain the **Manage usage** action.
- `subscription_sharing_workplace_individual_usage_limit_exceeded` selects the Business notice.
- **Copy request for admin** copies a message for the user's ChatGPT workspace admin.
- Copying does not send the message, change the limit, or switch billing.
- If clipboard access fails, the notice reveals a selectable request for manual copying.
- A successful request or a reconnect clears the recorded notice.

### Running workers locally

Each worker in the workspace can be started individually with `pnpm dev` from its directory (which renders local `.dev.vars`/config; bare `wrangler dev` bypasses the local launcher and requires copying `.dev.vars.example` to `.dev.vars`, e.g., `SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT=legacy-and-sts` for `session-ingest`). Workers communicate with Next.js over HTTP using env vars like `CLOUD_AGENT_NEXT_API_URL`, `CODE_REVIEW_WORKER_URL`, etc. Dev ports are defined in each worker's `wrangler.jsonc`.

The easiest way to run workers is with `pnpm dev:start` (see [Common Development Commands](#common-development-commands)), which starts groups of related services in a tmux dashboard.

### KiloClaw local setup

KiloClaw uses `docker-local` by default for local development — no Fly.io access required. To set it up:

1. Expose the Docker socket over loopback: `socat TCP-LISTEN:23750,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/var/run/docker.sock`
2. Build the local image: `cd services/kiloclaw && ./scripts/build-local-image.sh`
3. Run `pnpm dev:env` to create the `.dev.vars` file (already configured for docker-local)
4. Start KiloClaw: `pnpm dev:start kiloclaw`

See `services/kiloclaw/README.md` for more details, including how to switch to the Fly provider.

### Worker `.dev.vars` setup

Most workers require a `.dev.vars` file with secrets like `NEXTAUTH_SECRET` and `INTERNAL_API_SECRET`. A script automates this:

```bash
pnpm dev:env
```

The script (`dev/local/env-sync/`) scans every `.dev.vars.example` in the repo and `apps/web/.env.development.local.example`, resolves each variable's value, and writes (or patches) the corresponding generated local env file. Before applying, it shows a diff of what will change and asks for confirmation. Local Secrets Store checks and writes run across four independent Worker persistence directories at a time; set `KILO_ENV_SYNC_CONCURRENCY` to an integer from 1 through 32 to override that limit.

For fast worktree setup, pass `--missing-secrets-only`. It creates bindings that are absent from the local Secrets Store while preserving existing source-backed values; a normal `pnpm dev:env` continues to refresh those values from their configured sources.

Values are resolved using annotations in example env file comment lines:

| Annotation | What it does | Example |
|---|---|---|
| _(none)_ | Copies the value from `.env.local` if the key matches, otherwise keeps the template literal | `INTERNAL_API_SECRET=your-secret-here` |
| `# @override` | Always uses the template literal, even when `.env.local` contains the same key | `# @override` above a development-only bucket name |
| `# @url <service>` | Builds `http://localhost:<port>` from the service's dev port in `wrangler.jsonc` | `# @url nextjs` → `http://localhost:3000` |
| `# @from <KEY>` | Copies the value of a _different_ key from `.env.local` | `# @from CODE_REVIEW_WORKER_AUTH_TOKEN` |
| `# @pkcs8` | Copies from `.env.local` and converts PKCS#1 PEM keys to PKCS#8 format | `# @pkcs8` above a private key var |

For example, in a `.dev.vars.example`:

```bash
# @url nextjs
API_URL=http://localhost:3000

# @from CODE_REVIEW_WORKER_AUTH_TOKEN
BACKEND_AUTH_TOKEN=your-backend-auth-token
```

The `@url` annotation accepts multiple comma-separated services (e.g., `# @url svc-a,svc-b`) and appends path suffixes (e.g., `# @url nextjs/api/events`).

Run `pnpm dev:env` again after pulling changes that add new env vars to any `.dev.vars.example`.

### RSA environment keypair generation

Generate a dedicated RSA keypair when one runtime encrypts environment-backed secrets and another runtime decrypts them:

```bash
pnpm exec tsx dev/generate-rsa-env-keypair.ts -- \
  --out-dir <secure-output-dir> \
  --public-env <PUBLIC_KEY_ENV> \
  --private-env <PRIVATE_KEY_ENV>
```

The command requires a new output directory outside the repository, then writes restricted PKCS#8 private-key, SPKI public-key, and base64 env-assignment files without overwriting existing output. Store `private.pem` and `private.env` in an approved secrets manager and never commit them. Generate a separate keypair for each encryption domain; do not reuse deployment, agent-profile, or GitHub user-token keypairs.

### Local Grafana (reads prod Analytics Engine)

KiloClaw emits events to Cloudflare Analytics Engine (datasets `kiloclaw_events`, `kiloclaw_controller_telemetry`). A local-only Grafana is available for querying those datasets against the real production CF account — there is no local ClickHouse, and `wrangler dev` cannot simulate AE writes, but Grafana can always read what prod has already written.

Grafana is part of the `observability` group in the dev runner, so `pnpm dev:start observability` (or `pnpm dev:start all`) boots it alongside the other observability workers. It shows up in the tmux sidebar under `OBSERVABILITY` on port 4000.

One-time setup:

1. Create a Cloudflare user API token with a single permission: **All accounts → Account Analytics: Read**. No zone, DNS, or write permissions required — this is strictly a read-only token.
2. Add it to `.env.local` (the same file used by `pnpm dev:env`):
   ```
   CF_AE_TOKEN=<token>
   ```
3. `pnpm dev:start observability` — Grafana is available at http://localhost:4000 (default `admin`/`admin`).

The dev runner generates a small `dev/.env.compose-secrets` file containing only the `.env.local` keys that `dev/docker-compose.yml` interpolates (including `CF_AE_TOKEN`) and passes it to `docker compose` via `--env-file`, so the token reaches the Grafana container via env substitution without being loaded into the runner's `process.env`. The full Vercel-pulled `.env.local` is not passed to Compose, because its parser rejects JSON values with unescaped inner quotes. Naming any file replaces Compose's default lookup, which is why `dev/.env` — this worktree's Compose project and infra ports — is named too. Shell exports still override file values.

If `CF_AE_TOKEN` is missing, Grafana will still boot — only dashboard queries fail. The runner prints an advisory warning at startup. See [dev/grafana/README.md](./dev/grafana/README.md) for full provisioning details and dashboard coverage.

### Limitations in local dev

- **Service bindings** resolve locally for Workers launched together by `pnpm dev:start` when the bound target is running. Bindings to optional services remain unavailable unless their owning group is started (for example, session-ingest -> o11y requires the `observability` group).
- **Webhook → KiloClaw Chat** triggers require the KiloClaw worker running on port 8795. The webhook worker calls it via `KILOCLAW_API_URL` (HTTP, not a service binding) to deliver messages to Stream Chat. Stream Chat credentials (`STREAM_CHAT_API_KEY`, `STREAM_CHAT_API_SECRET`) must be in `kiloclaw/.dev.vars`.
- **Cloudflare Containers** (used by Cloud Agent Next) always run on Cloudflare's remote infrastructure, even in dev mode. Purely local execution is not possible.
- **Analytics Engine writes** are no-ops in `wrangler dev` — there is no local AE simulator. Reads against the real prod datasets still work via the local Grafana above. **Pipelines** and **dispatch namespaces** don't work locally.

### What works without running any workers

The core Next.js app handles profiles, organizations, usage tracking, billing, and the OpenRouter inference proxy without any workers. Features that require a specific worker (e.g., Cloud Agent sessions, code reviews) will fail gracefully or show connection errors if that worker isn't running.

### Multi-worktree support

Run `pnpm dev:worktree:prepare` in a new worktree to install dependencies and
generate its local environment. It does not copy environment files from another
checkout. Set any optional integration overrides in the new worktree explicitly.

If you use `git worktree` to run multiple checkouts simultaneously, set the `KILO_PORT_OFFSET` environment variable to avoid port collisions between worktrees:

```bash
# Automatic offset derived from the worktree directory name (0 for the primary worktree):
export KILO_PORT_OFFSET=auto

# Or a fixed numeric offset (added to every service port):
export KILO_PORT_OFFSET=100
```

With `auto`, the primary worktree gets offset 0 (default ports), and secondary worktrees get a deterministic offset based on the directory name. The offset is added to the Next.js port (3000), all worker dev ports, and the URLs generated by `pnpm dev:env`. Use the same offset when syncing env values and starting or restarting services in a worktree.

`pnpm dev:start` also passes a worktree-local Wrangler service-discovery registry at `.wrangler/dev-registry` into its tmux session. For worktrees with distinct `kilo-dev-*` session names, this allows concurrent offset Worker stacks such as `agents` to use the same local Worker names without resolving bindings to Workers running from sibling worktrees. The absolute registry path is recorded in `dev/logs/manifest.json` for diagnostics.

Infrastructure containers (`postgres` on 5432, `redis` on 6379, `redis-http` on 8079, `grafana` on 4000) follow the offset too, and a worktree with an offset runs them in its own Docker Compose project. It therefore has its own database, its own volume, and its own container lifecycle: `pnpm dev:stop` tears down only that worktree's containers, and no sibling worktree loses its connections. Run `pnpm drizzle migrate` and seed the data you need in each worktree — a new worktree starts with an empty database. Seeds that store a BYOK key or a Coding Plan inventory credential (`app:byok-e2e-fixture`, `coding-plans:available-credentials`, `coding-plans:demo-data`, `coding-plans:occupied-minimax-byok`) call the local `byok-kms` service, so run them while `pnpm dev:start` is running. In a worktree with a port offset, use `pnpm dev:start`: it starts `byok-kms` on the offset port the seeds call, while a bare `pnpm dev:byok-kms` (with `docker compose -f dev/docker-compose.yml up -d local-kms`) listens on the default port and only suits the primary checkout. When `.env.local` leaves the KMS variables blank, the seed uses this worktree's local service and dev token. The primary checkout keeps the default project and the default ports.

`pnpm dev:infra-env` publishes the endpoints, and `pnpm dev:start` and `pnpm test:db` call it for you:

- `dev/.env` carries `COMPOSE_PROJECT_NAME` and one `KILO_*_PORT` per container. Docker Compose reads that file by default, so a plain `docker compose -f dev/docker-compose.yml …` in a terminal uses the same project and ports.
- `.env.local` gets this worktree's `POSTGRES_URL`, `REDIS_URL`, `UPSTASH_REDIS_REST_URL`, and `BYOK_KMS_SERVICE_URL` (plus the dev `BYOK_KMS_SERVICE_TOKEN` when it is empty), which is what Next.js, drizzle-kit, and `pnpm dev:seed` read. A value that names another host (a remote database, a tunnel) is left alone.
- `apps/web/.env.test.local` gets this worktree's `POSTGRES_URL`, and nothing else. The Jest setup loads `apps/web/.env.test`, which commits the default port, with `override: true`, and it never loads `.env.local`. `.env.test.local` is the last file that setup loads, so it is the one place a worktree can put its own port. Without it, every worktree's `pnpm test` runs against port 5432, and two worktrees drop each other's `postgres-<worker>` databases mid-run.
- Every worker command gets `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, because each `wrangler.jsonc` commits a `localConnectionString` on the default port.

The Next.js dev script reads `REDIS_URL` and `UPSTASH_REDIS_REST_URL` from the shell, then from the env files, and falls back to `redis://localhost:6379` and `http://localhost:8079`. It also exports `UPSTASH_REDIS_REST_TOKEN=example_token` for the shared `@upstash/redis` REST helper; `REDIS_URL` serves Chat SDK state because `@chat-adapter/state-redis` uses the Redis TCP protocol.

## Admin webhook inspection

Webhook request records and request logs use the session-viewer permission contract
(`is_admin` and `can_view_sessions`). Local admin fixtures used to inspect these
records must have both flags enabled. This applies to personal and organization
triggers.

## First credit-pack purchase email

The backend schedules one marketing email after the first production credit-pack purchase, across Apple and Google combined.

- The credit grant records `firstCreditPackPurchase` in its existing audit row. The grant and audit commit together.
- `/api/cron/store-credit-web-tip` runs hourly. A purchase becomes eligible 24 hours after the credit grant.
- Existing production buyers receive no backfill. Sandbox purchases do not start the campaign.
- The dispatcher excludes blocked, disabled, deleting, and bot accounts, web top-up buyers, and purchases with an effective refund.
- The dispatcher stops starting recipients after three minutes. Deferred recipients remain unclaimed for the next hourly run.
- Marketing Mailgun requests time out after 30 seconds. Transactional requests keep their existing timeout behavior.

The sender uses `packages/web-shared/src/marketing-emails/storeCreditWebTip.html`, separate from the transactional template catalog.
Mailgun applies its global and `marketing`-tag suppression lists.
The email's unsubscribe link stops tagged marketing messages without stopping untagged receipts.
The copy makes no fixed price or percentage claim; other fees and taxes can apply.

The dispatcher claims each account in `transactional_email_log` before delivery.
If the provider is not configured, the next cron run can retry.
A crash after the claim or an ambiguous provider error can lose an email; retaining the claim prevents duplicate delivery attempts.

In local development, the real sender captures rendered HTML in `dev/logs/emails/` without sending an external email.

## Troubleshooting

### Node version mismatch

If you see errors about unsupported Node.js versions, ensure you're using the pinned Node 24 release:

```bash
nvm use
node --version  # Should output v24.24.0
```

### Database connection errors

Make sure the PostgreSQL container is running:

```bash
docker compose -f dev/docker-compose.yml up -d
docker ps | grep postgres
```

The connection string used by the app is `postgres://postgres:postgres@localhost:5432/postgres`, or the `POSTGRES_URL` in `.env.local` when the worktree runs on a port offset.

### Missing `.env.local`

The dev server won't start without environment variables. Set the needed values in `.env.local` by hand.

### `pnpm install` fails with engine mismatch

This means your active Node.js version doesn't match the supported 24.x range in `package.json`. Switch to the pinned local version with `nvm use`.

### Git LFS files show as pointer files

If image/video files appear as small text files with `oid sha256:...`, run:

```bash
git lfs pull
```

## Agent morning briefings

Morning briefings are scheduled snapshot digests for explicitly enabled Personal and organization contexts.
Reading preferences does not enable a context or create a schedule.
Users configure a timezone, night start, morning start, morning end, model, and finite generation budgets.
Notifications require a separate opt-in.

The morning scheduler captures recent session metadata once for each enabled context.
The snapshot contains current status, verified pull request links, available session summaries, and a bounded final-response excerpt.
It describes the latest available state at capture time, not an exact historical reconstruction.
Counts describe selected sessions, not exhaustive overnight totals.
Reports show the capture time and disclose selection limits.
They do not report overnight spending or infer success from an idle session.

Session ingestion stores one redacted completed-response excerpt per eligible session.
Streaming fragments, reasoning, and tool output do not become briefing excerpts.
A newer completed response replaces the previous excerpt.
Context changes and account deletion clear the excerpt.
The collector does not maintain a separate event ledger or an evidence retry queue.

The scheduler saves bounded, immutable evidence in `agent_briefing_snapshots`.
The summary worker atomically claims each due report and generates its summary asynchronously.
Report reads do not refresh evidence, scan transcripts, or start generation.
The structured digest remains available while generation runs or fails.
Saved content requires current context and referenced-session access.
Reports expire through the existing retention policy.
Manual creation, historical period selection, preparation drafts, and manual summary retries are not available.

Pricing estimates use the model picker's configured provider prices and the stored target for model aliases.
The gateway preserves bounded-request price ceilings and model access checks.
Each charged retry retains a distinct usage receipt with its committed or queued delivery state.
A usage identifier marks an attempt the gateway billed, including an answer the caller never received.
The summary worker stops a transient retry when it observes that identifier.
A delayed receipt can still permit another charged attempt; this check does not enforce a cumulative spending ceiling.
Settlement waits for every recorded receipt, within the existing delivery window.
A later receipt reopens settlement after an earlier attempt settled.
The displayed cost sums usage rows once, including rows delivered after another attempt.
The default summary model is `~deepseek/deepseek-flash-latest`.

The protected cron routes are `/api/cron/agent-briefing` and `/api/cron/agent-briefing-summaries`.
They use the existing cron authorization, database, gateway, and notification configuration.
Use `pnpm dev:seed app:agent-briefing --help` for the scheduled snapshot fixture.
Run local verification with an isolated database, fake accounts, and local notification and inference fixtures.

### Cutover deployment

The generated migration creates the snapshot store and removes the obsolete event and report stores.
The existing deployment workflow applies migrations before promoting web and worker code.
Do not apply this destructive cutover while an older producer or summary worker can use the retired stores.
Disable the old briefing cron jobs and settle outstanding briefing usage before retiring the old report store.
Quiesce old event producers before the migration, then deploy the matching web, gateway, notification, and session-ingest code.
Enable contexts explicitly after deployment.
Do not treat an unshipped user interface as proof that its ingestion code is inactive.

### Summary retry rollout

The gateway marks a refusal that replaces an already-accounted answer.
The summary worker must not retry that refusal.
The repeat guard reads the usage identifier the deployed gateway already writes for a billed attempt, so it adds no gateway behavior.
The scheduled workflow promotes the gateway marker producer before the matching web retry consumer.
Web promotion requires successful gateway staging and promotion, or both gateway jobs skipped.
A failed, cancelled, or mismatched gateway rollout blocks web promotion.
Manual deployments must use the same producer-first order.

Charge accounting retains the deployed receipt fields in `chargeAccounting.generations`.
Charged attempts share a generation identifier but retain distinct usage identifiers and delivery states.
An older reader therefore retains every attempt when it reconciles or rewrites the accounting record.
