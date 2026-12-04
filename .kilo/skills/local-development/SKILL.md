---
name: local-development
description: Start, reuse, inspect, or browser-test local apps and services in this monorepo. Use for local service status, generated endpoint configuration, worktree ports, fake-user login, restarts, and logs.
---

# Local development

In a Kilo Cloud Agent sandbox, load the `cloud-agent-sandbox` skill first.

Read `DEVELOPMENT.md` for human setup and service procedures. Read `ENVIRONMENT.md` for the environment-variable inventory. Shared web environment mutations are governed by `apps/web/AGENTS.md`; do not use this skill for that workflow.

## Start or reuse services

Before accessing local app or service endpoints, inspect this worktree's services:

```bash
pnpm dev:status --json
```

Reuse an active session and its reported ports. Do not start a competing stack.
`dev:start` cannot add services to an existing session. If the active session
does not include required services, stop it with `pnpm dev:stop`, then recreate
it with the complete needed group or named-service selection:

```bash
KILO_PORT_OFFSET=auto pnpm dev:start <needed-group-or-services>
```

When no session is active, start only the needed group or named services. If
generated local endpoint configuration is needed first, run the matching
selector, then start that same selection with the same automatic offset:

```bash
KILO_PORT_OFFSET=auto pnpm dev:env <needed-group-or-service>
KILO_PORT_OFFSET=auto pnpm dev:start <needed-group-or-service>
```

After startup or reuse, obtain actual ports from `.dev-port`, `pnpm dev:status --json`, or `dev/logs/manifest.json`. Never assume defaults. Open web at `http://localhost:<reported-port>/`.

A worktree on a port offset runs its own database container and starts empty. Run `pnpm test:db` for migrations, then seed the data the task needs. Read the connection string from this worktree's `.env.local`; never assume port 5432.

The model catalog also starts empty, so gateway routing, model lists, and admin custom LLM saves fail until it is filled (the web log shows `[getGatewayModels] no OpenRouter models found in the database`). Sign in as an admin (see "Fake login"), open `/admin/gateway`, and on the Sync Providers tab run **Metadata cache refresh**, then **Provider and model sync**. These syncs fetch live upstream catalogs, so they are not a `pnpm dev:seed` topic. The crons in `apps/web/vercel.json` run every 5 minutes only on Vercel, and nothing schedules them locally, so run these by hand.

Run `pnpm test:db` before `pnpm test` in a worktree. It writes this worktree's database to `apps/web/.env.test.local`, which is the only file the Jest setup loads that can hold it. Without that file, Jest runs against port 5432 and drops a sibling worktree's test databases.

## Fake login

Use:

```text
http://localhost:<reported-port>/users/sign_in?fakeUser=<fake-email>&callbackPath=<path>
```

Always set `callbackPath` to destination page. Build `<fake-email>` as `kilo-<username>-<time including seconds>@example.com`, where username comes from home directory. For admin access, email must end in `@admin.example.com`. Wait for account-creation spinner to finish. Open admin panel from top-right account menu.

A fake-login URL keeps an existing session. To switch users, sign out at `http://localhost:<reported-port>/api/auth/signout` first.

Admin pages ask for a passkey when `ADMIN_STEP_UP_ENABLED=true`. Exporting the variable in the shell does not reach running services. To browse admin pages locally, add `ADMIN_STEP_UP_ENABLED=false` to `apps/web/.env.development.local`, run `pnpm dev:restart nextjs`, and remove the line when done.

## Browser testing

Run browsers headless. Open a visible browser window only when the user asks for one.

The agent's built-in browser tools (`browser_open` and the `browser_*` automation tools) drive a visible browser that the user watches, so they count as a visible window. Do not use them for local testing or screenshots unless the user asks to watch. Write a Playwright script outside the repository instead. `@playwright/test` resolves only from `apps/web`, so load it through `createRequire`:

```js
import { createRequire } from 'node:module';

const require = createRequire('<repo-root>/apps/web/package.json');
const { chromium } = require('@playwright/test');
const browser = await chromium.launch(); // headless by default
```

Run it with `node <script>.mjs`. Sign in with the fake login URL above. New fake users stop at account verification and land on `/profile`, so wait until the URL leaves `/users/` and `/account-verification`, then go to the destination page.

Organization request log details show provider routing only when `R2_ACCOUNT_ID` and the `R2_AI_PROVIDER_METADATA_*` variables in `.env.local` are set; there is no local emulator.

## Service management

| Command or path | Use |
|---|---|
| `dev/logs/manifest.json` | Static service and port snapshot written by `dev:start`. |
| `pnpm dev:status` | Live service status and ports. |
| `pnpm dev:status --json` | Machine-readable session, offset, service, port, status, and group data. |
| `pnpm dev:restart <service>` | Restarts a running service. |
| `dev/logs/<service>.log` | Service log file. |

Use `tail -f dev/logs/<service>.log` to follow a service log.
