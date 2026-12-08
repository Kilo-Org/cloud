# Pages

Shared documents that people and agents edit together. One Cloudflare Worker
serves the editor, the HTTP API and an MCP server, and people sign in with
their Kilo accounts.

Pages source lives in `nteract/nteract`, directory `apps/pages`. nteract
builds it and publishes each build as a release asset. This folder holds what
this repository decides about a deployment: which release is deployed, and the
Worker's Wrangler configuration. The same release carries the output shell, a
second Worker that serves the sandboxed frames a Page's interactive views run
in. `services/pages-output` deploys it from the pin in this folder. The build runs no nteract code. One exception
sits in Wrangler: when Cloudflare refuses an upload with a startup error,
`wrangler deploy` loads the bundle in a local workerd to explain it. There it
has network access but no environment, files or `nodejs_compat`.

## Architecture

```
source.json → nteract release pages-<build_id> + sha256 of its archive
  → pnpm run build (download, check sha256, read archive, compare configurations)
  → dist/worker (Worker module + WASM), dist/public (browser assets)
wrangler.jsonc → wrangler deploy

source.json → the same archive, read by the same code
  → ../pages-output: pnpm run build (compare output/wrangler.json, check output/worker.js)
  → ../pages-output/dist/worker.js
../pages-output/wrangler.jsonc → wrangler deploy (nteract-pages-outputs)
```

| File                  | Holds                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `source.json`         | The release tag and the sha256 of its archive, for this Worker and the output shell       |
| `wrangler.jsonc`      | What deploys: the Worker's name, route, bindings, migrations, cron triggers and variables |
| `scripts/build.mjs`   | Downloads the pinned archive, checks it, and fills `dist/`                                |
| `scripts/pin.mjs`     | Moves the pin to a release, after checking its attestation                                |
| `scripts/pinned.mjs`  | Reads `source.json`, downloads the archive and checks it; both builds call it             |
| `scripts/package.mjs` | The checks on the archive and its configuration                                           |

A Pages package ships a deployment-neutral `wrangler.json`: the fields the code
fixes (Durable Object classes, migrations, cron triggers, asset handling,
compatibility date and flags, `NOTEBOOK_CLOUD_OIDC_FLOW`,
`PAGES_OAUTH_METADATA_EGRESS`), with no name, route, database, bucket or other
variable. The build compares those fields with `wrangler.jsonc`
and fails on any difference, naming the fields. So a release that adds a
Durable Object class, a migration or a cron trigger changes `wrangler.jsonc` in
the pull request that moves the pin, where it is reviewed.

The build reads the archive as untrusted input. It accepts regular files at
the package's paths only: no links, no directory entries, no `.` or `..`
components, no file outside `worker/`, `public/`, `output/`,
`build-receipt.json` and `wrangler.json`, and no two names that differ only in
case. `output/` holds exactly `output/worker.js` and `output/wrangler.json`,
both required. This build copies `worker/`, `public/` and `build-receipt.json`
into `dist/`; `output/` never reaches this Worker's modules or assets. Under `public/`,
names starting with `_` configure the asset server, so it refuses them except
the package's `_headers`. Its contents are not checked: the Worker runs before
the asset server and can set any header itself. Names from the archive are
quoted when printed, so they cannot write workflow commands into the job log.

## Environments

|                      | Dev                                                        |
| -------------------- | ---------------------------------------------------------- |
| Worker               | `pages-dev`                                                |
| Address              | `https://pages-dev.kiloapps.io`                            |
| D1, auth and catalog | `pages-dev-auth`                                           |
| D1, usage            | `pages-dev-usage`                                          |
| R2                   | `pages-dev-assets`                                         |
| Durable Objects      | `Page`, `Catalog`, `PageRecords`, `Space` (SQLite classes) |
| Cron triggers        | `5 0 * * *`, `35 * * * *`                                  |

The address is public and anyone with a Kilo account can sign in. People keep
real work on `pages-dev`. A deploy may change its code, but never reset, delete
or recreate the Worker, its D1 databases, its R2 bucket or the documents its
Durable Objects hold.

`pages-dev.kiloapps.io` is a Workers custom domain on the `kiloapps.io` zone.
It is the Worker's only address: `workers_dev` is `false`, because
the Worker checks every request against one origin. The route names its zone:
without `zone_name` the API can answer "Can't infer zone from route".

There is one Worker, so `pages-dev` is the base configuration and
`deploy-workers.yml` deploys it as its `production` target. There is no
`env.staging`, so the staging pipeline skips Pages.

## Authentication

People sign in with Kilo accounts, through the web app. `/api/auth/login`
sends the browser to `/pages-auth` on `PAGES_KILO_APP_URL` with this
deployment's audience, `pages-dev`, and a one-time `state`. The web app looks
up the deployment's address from the audience and sends the browser back to
`/api/auth/kilo/callback` there with a code. The Worker trades the code at
`/api/pages-auth/exchange` for the account's id, name and organizations. Pages
holds no Kilo token. A session lasts 8 hours and is not renewed: the browser
goes through Kilo again. The account is named `user:kilo:<id>`.

The deployment has no API keys. A bearer token Kilo minted for one of its
agents is checked with Kilo, through the same exchange the browser sign-in
uses: a `delegated-workload` JWT for this deployment, or a UTS `at+jwt` with
`pages-dev:tools.use`. Any other bearer that Pages did not issue gets 401
`api_keys_unsupported`, and the Worker makes no outbound request for it.

An email invitation is claimed with a verified address. The exchange answers
with `user.verified_email` only when the account's sign-in method proves the
address; without it, the person cannot accept an invitation.

A Page or a Project can be shared with a Kilo organization its owner belongs
to. Pages records the organizations from each exchange in the `kilo_memberships`
table of the `DB` database, which the Worker creates when it first needs it.

### Agents

The Worker is its own OAuth server for `/mcp`. A person signs in with their
Kilo account and approves a consent page. The client gets a Pages token, never
a Kilo one.

| Client                                                                                                            | Admitted by                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Any client with a valid public HTTPS client ID metadata document (Claude, Claude Code, ChatGPT, Codex and others) | The metadata document. Known client names are display labels; an unfamiliar client is named by its host on the consent screen |
| Kilo CLI                                                                                                          | Its fixed client id, `pages-kilo`                                                                                             |

Every metadata client still needs valid metadata, a listed callback, PKCE S256,
sign-in and consent. The Worker fetches the document through Cloudflare's
public routing: the `global_fetch_strictly_public` compatibility flag and
`PAGES_OAUTH_METADATA_EGRESS=public-https` are both required, and without the
variable every new metadata authorization gets a 503. The flag covers every
`fetch` the Worker makes, including the sign-in exchange with the web app.
`PAGES_OAUTH_ANY_CLIENT_DOCUMENT` is obsolete and has no effect. Read "Outbound
requests" in nteract's `apps/pages/DEPLOYMENT.md` for the boundary.

`/llms.txt` and `/connect` describe these routes to agents and to people.

## API Endpoints

| Endpoint                | Method | Auth              | Description                                   |
| ----------------------- | ------ | ----------------- | --------------------------------------------- |
| `/health`               | GET    | None              | Health check. Reports the build id as `build` |
| `/api/auth/login`       | GET    | None              | Starts sign-in through the Kilo web app       |
| `/mcp`                  | POST   | Pages OAuth token | MCP server                                    |
| `/api/tools`            | POST   | Signed in         | The same tools over HTTP                      |
| `/connect`, `/llms.txt` | GET    | None              | How to connect an agent                       |

"HTTP and MCP tools" in the Pages source's `REFERENCE.md` describes the tools.

## Deployment

Deployed by `deploy-workers.yml`, like the other Workers. It finds this folder
by its `wrangler.jsonc`, runs `predeploy` (`pnpm run build`), then
`wrangler deploy`. A merge to `main` that changes this folder, or a workspace
it depends on, deploys `pages-dev`. Nothing else deploys it: no Wrangler
deploy from a laptop.

A change to `source.json` also deploys `services/pages-output`, the output
shell, in the same run. The two deploys run side by side, in no fixed order,
each with its own retry. The shell serves a fixed bootstrap document, and the
viewer sends the frame runtime from its own build, so a runtime or port
protocol change needs no shell change. A change to the bootstrap adds a new
frame path, and the shell keeps the previous one for at least one release.
A release that changes the bootstrap at the same path does not work with the
previous viewer: interactive views fail to start until both Workers run it, and
for good if one deploy job fails. Say so in the pull request that moves the
pin, re-run a failed job at once, and roll the two Workers back together. The
viewer's default frame address is the shell's origin, so this Worker sets no
`PAGES_OUTPUT_FRAME_URL`.

A deploy is a pull request that moves the pin. Run the "Pages package release"
workflow in nteract for the commit you want, then pin its release here:

```bash
pnpm run pin pages-<build_id>
```

`pin` downloads the archive with `gh`, checks it against the release's digest
file, and runs `gh attestation verify` against nteract's release workflow
before it writes `source.json`. The deploy job checks only the sha256, so the
pin is where the archive's origin is checked. Link the nteract compare range in
the pull request. If the build reports that `wrangler.jsonc` differs, change it
in the same pull request. `/health` reports the build id as `build`, and the
shell's `https://pages.kilousercontent.com/health` answers
`pages-output-v2 <build_id>` with the same id.

### Development

From this folder, with Node 22 or newer:

```bash
pnpm install --filter '{.}...'
pnpm run build
pnpm exec wrangler deploy --dry-run
```

```bash
pnpm test
pnpm typecheck
```

`pnpm run build -- --archive FILE` reads an archive built by nteract's
`scripts/release-package.mjs` instead of downloading one; the digest check
still applies. There is no `wrangler dev` here. Run Pages locally from its own
repository.

### Rollback

```bash
pnpm exec wrangler rollback --name pages-dev
```

This puts the previous version back at once, with no build. When the release
changed the output shell's bootstrap, roll back `nteract-pages-outputs` in the
same step (see `../pages-output/README.md`). Then revert the `source.json`
change, or the next deploy puts the newer build back.

A rollback changes code only:

- Durable Object, D1 and R2 data stay as the newer version left them. A
  release that changes stored data cannot be undone this way, and the older
  code has to read what the newer one wrote. `build-receipt.json` lists the
  document formats a build reads and writes; when a bump changes them, say in
  the pull request whether the previous build can still open the documents.
  The data is people's work: there is no "empty it and deploy again".
- A document stamped with a schema feature the older build doesn't know
  (`model/features.json` in the Pages source) opens read-only in that build.
  When a bump adds a feature that ordinary edits or comments stamp, roll
  forward with a fix instead of rolling back.
- Cloudflare refuses a rollback to a version from before a Durable Object
  migration.
- A version runs with the secret values it was deployed with. Before a
  rollback across a secret rotation, read "Session key rotation" in nteract's
  `apps/pages/DEPLOYMENT.md`.

## Secrets

No secret is in this repository.

| Secret                                                | Where it is set                                                                                              | Description           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------- |
| `CLOUDFLARE_API_TOKEN`                                | Repository secret, read by `deploy-workers.yml`                                                              | Publishes the Worker  |
| `NOTEBOOK_CLOUD_APP_SESSION_KEYS`                     | Infisical `/workloads/pages-dev`, read over the Worker's `STS` binding                                       | Session keyring       |
| `PAGES_SLACK_BOT_TOKEN`, `PAGES_SLACK_SIGNING_SECRET` | Staged STS grant: Infisical `/workloads/pages-dev`, read over the same binding once the pin below reads them | Slack app credentials |

The Worker binds `sts` at `SecretsBroker` with `props.caller` `pages-dev`, and
`services/sts/policy/pages-dev.yaml` grants it the session keyring and the two Slack keys in
production, the one environment it deploys. STS reads a name from `/workloads/pages-dev` when it
is there, else from `/shared`. A new value reaches running isolates within about nine minutes: STS
refreshes the bundle within four minutes and the Worker caches it for five. Rotation needs no
deploy.

The Worker's three secrets are read over the `STS` binding; no Worker secret is set. Sign-in
handoff, the agent-token exchange and organization member search call the web app's pages-auth
routes with scoped STS tokens (`web:pages-auth.exchange` and
`web:pages-auth.organization-members.read`), so neither the Worker nor the web app holds a shared
deployment secret. The web app admits these tokens under either known `PAGES_AUTH_ACCEPT` value.

Rotating the session keyring replaces it in `/workloads/pages-dev`. Losing a valid keyring
signs browser sessions out, and `/health` answers `500 server_misconfigured`
until a valid keyring returns.

## Environment Variables

Plain variables, set in `vars` in `wrangler.jsonc`.

| Variable                            | Description                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`      | The Worker's public origin. Links, the MCP metadata and browser origin checks all use it                                                                                                                                                                                                     |
| `PAGES_KILO_APP_URL`                | The Kilo web app that signs people in. Setting it turns on Kilo sign-in and turns API keys off                                                                                                                                                                                               |
| `PAGES_KILO_AUDIENCE`               | The name the web app holds this deployment under. Sign-in fails unless it is an audience in the web app's `pages-auth-clients.ts`                                                                                                                                                            |
| `PAGES_KILO_SCOPED_EXCHANGE`        | `true` makes browser sign-in (with browser challenge/verifier) and agent-token exchange (`{ token, audience }`) mint a `web:pages-auth.exchange` token at STS                                                                                                                                |
| `PAGES_KILO_SCOPED_DIRECTORY`       | `true` makes organization member search and member resolution mint a `web:pages-auth.organization-members.read` token instead of presenting the shared deployment secret                                                                                                                     |
| `PAGES_DEFAULT_PAGE_QUOTA`          | How many active Pages one account may hold                                                                                                                                                                                                                                                   |
| `PAGES_CATALOG_INDEX`               | Epoch label of the D1 catalog index                                                                                                                                                                                                                                                          |
| `PAGES_SOCIAL_CARD`                 | Key of the link-preview card in the `pages-dev-assets` bucket, `brand/social-card-<12 hex>.png`. Pages serves it at `/social-card.png?v=<12 hex>` in the tags of `/`, `/connect`, every app route and Page links with no published preview. Without it, Pages serves the card in its package |
| `NOTEBOOK_CLOUD_OIDC_FLOW`          | `server`. Structural: the package names it, and the build checks it                                                                                                                                                                                                                          |
| `PAGES_OAUTH_METADATA_EGRESS`       | `public-https`. Structural: the package names it, and the build checks it. Tells Pages the Worker fetches client metadata as public Internet traffic, which the `global_fetch_strictly_public` compatibility flag provides. Without it, new metadata authorizations get a 503                |
| `PAGES_SEARCH_INDEX`                | Body-text search epoch label. `false` turns search off. Each account's index lives in its `Catalog` object's SQLite storage. Turning search back on, or deploying again after a rollback, needs a label this deployment has not used, so every index re-checks its Pages                     |
| `PAGES_COMMENT_INBOX`               | Per-account comment inbox behind `/inbox`. `false` turns it off. Each account's inbox lives in its `Catalog` object's SQLite storage and fills as Page hosts load or their comments change. A Page deleted while it is off still leaves the inboxes it reached                               |
| `NOTEBOOK_CLOUD_ANACONDA_API_KEY_*` | Not read while `PAGES_KILO_APP_URL` is set                                                                                                                                                                                                                                                   |
