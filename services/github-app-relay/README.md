# GitHub App relay

A small Node service on one GCP VM with a fixed public IP on the Kilo-Org GitHub IP allow list.
Its single purpose is forwarding production Kilo STS's pinned GitHub App token calls
(installation lookup, token creation, and token revocation) for Cloudflare Workers whose own
egress the allow list refuses.

The allowed GitHub Apps — `kilo-maintainer`, the read-only and cap-limited workflow Apps,
`kilo-release-committer`, `kilo-env-sync`, `kilo-kwf-gh-runner`, and the read-only
`kilo-infra-github` — and each App's pinned App ID, installation ID, owner,
and slug are defined in `STS_GITHUB_APP_RELAY_INSTALLATIONS` in
`packages/sts-contracts/src/github-app-token.ts`.

STS (`services/sts`) is the only caller. The relay holds no GitHub private key and stores no token.

## Routes

Exact paths under `/sts-github-app`, zero query parameters, no dot segments, no encoded slashes,
and no redirects. Every upstream call goes to the fixed origin `https://api.github.com`:

| Method & Path | Upstream GitHub endpoint | Purpose |
|---|---|---|
| `GET /sts-github-app/orgs/Kilo-Org/installation` | `GET /orgs/Kilo-Org/installation` | Look up the installation for the App named by the JWT `iss` |
| `POST /sts-github-app/app/installations/<installation id>/access_tokens` | `POST /app/installations/<installation id>/access_tokens` | Mint a scoped installation token (JSON `{ repositories, permissions }` at most `GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES` bytes) for one configured App |
| `DELETE /sts-github-app/installation/token` | `DELETE /installation/token` | Revoke an unverified installation token |

`GET /healthz` answers `ok\n` without credentials and without a log line. Any other path returns
`403 not_allowed` with `x-kilo-relay-error: path_not_allowed`.

## Authentication & provenance

- `Kilo-Relay-Authorization: Bearer <STS token>`: a short-lived production STS service token signed
  by STS's own `TokenSignerDO` (`workload: sts`, `audience: github-app-relay`,
  `scope: github-app-relay:sts.github-app-mint`). No external STS policy grants this scope. The
  relay pins `/sts-github-app/*` exclusively to the **production** STS verifier; non-production tokens are
  refused with `401`, and if no production verifier is configured every route fails closed with
  `403 not_allowed`.
- `Authorization`:
  - On `GET` and `POST`: a short-lived `RS256` GitHub App JWT (`iss` matching a configured App's
    pinned `clientId`, lifetime `<= 600 s`).
  - On `DELETE`: a GitHub installation token (`token <credential>` or `Bearer <credential>`).
- **Provenance headers:**
  - Every GitHub-forwarded response (200/201/204 and passthrough 401/403/404/422/429 errors) is
    stamped with `x-kilo-relay-upstream: github` and never carries `x-kilo-relay-error`.
  - Every relay-originated refusal (400/401/403/405/413/502/503) carries `x-kilo-relay-error` and
    never carries `x-kilo-relay-upstream`.
- For `GET /orgs/Kilo-Org/installation`, the relay verifies GitHub's `200` response against the
  installation selected by the App JWT's `iss`: `id`, `app_id`, `app_slug` and `account.login`.
  GitHub's [installation schema](https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.2022-11-28.json)
  requires `app_id`. A missing or mismatched value returns `502` instead of an installation.
  The relay forwards only `id`, `app_slug` and `account.login` to STS.
- Upstream `201` responses are
  verified as follows, with both cases requiring an expiry of at most `1 h` (the code allows a
  2 min clock tolerance):
  - When only organization permissions are requested (every requested permission is in
    `GITHUB_APP_ORGANIZATION_PERMISSION_NAMES`) and the reply's `repositories` is absent or an
    empty array, `repository_selection` may be `"selected"` or `"all"`, no implicit
    `metadata: read` is allowed, and the returned permissions must exactly match the request.
    A `repositories` value that is present but not an array is rejected.
  - In all other `201` replies — including an organization-only request whose reply returns
    repositories — `repository_selection` must be `"selected"`, the repositories must exactly
    match the request case-insensitively under the pinned owner, and the permissions must
    exactly match the request plus an optional implicit `metadata: read`.

  Requests still require a non-empty `repositories` array. In either case, an unverified token
  is revoked best-effort and rejected with `502`.

## Logs

One JSON line per request on stdout (journald): time, method, route name (`sts-installation`,
`sts-access-tokens`, `sts-revoke`), caller workload, STS environment, status, refusal reason, and
duration. Never logs a path parameter, query, header, JWT, token, repository list, permission map,
or body. Caddy keeps no access log.

```sh
sudo journalctl -u github-app-relay --since -1h
```

## Configuration

`deploy/config.json` is the single source of truth for the relay's public origin,
loopback host, and loopback port. `src/main.ts` imports those defaults at build
time, and `deploy/deploy.sh` renders concrete `Caddyfile` and
`github-app-relay.service` artifacts from them. Non-secret environment variables
(`deploy/github-app-relay.service`):

| Variable | Default | Meaning |
|---|---|---|
| `RELAY_PUBLIC_URL` | `deploy/config.json` `publicOrigin` | Public origin for RFC 9728 challenges |
| `RELAY_LOOPBACK_HOST` | `deploy/config.json` `loopbackHost` | Loopback interface to bind |
| `RELAY_PORT` | `deploy/config.json` `loopbackPort` | Loopback port Caddy proxies to |

`deploy/deploy.sh` also accepts `RELAY_PUBLIC_URL`, `RELAY_LOOPBACK_HOST`, and
`RELAY_PORT` overrides for rendering deployment artifacts.

## Checks

```sh
pnpm --filter github-app-relay typecheck
pnpm --filter github-app-relay lint
pnpm --filter github-app-relay test
pnpm --filter github-app-relay build   # dist/server.mjs, the one file the host runs
bash services/github-app-relay/test/caddy.sh  # Linux amd64, requires network and jq
```

## Deploy

The host is the e2-micro VM `github-relay` in project `kilocode`, zone `us-central1-a`, with
reserved regional static IP `136.119.16.41` (`migration-proxy-github-relay`, `us-central1`,
Premium tier) on the Kilo-Org GitHub IP allow list. Debian 12, no service account, Shielded VM,
OS Login. Caddy serves TLS 1.3 on 443 with X25519MLKEM768 or P-384 key exchange and two-year
HSTS including subdomains. It obtains a P-384 certificate via Let's Encrypt TLS-ALPN-01 in a
separate store, preserving the previous certificate for rollback. The relay listens on the
loopback host and port from `deploy/config.json` under systemd `github-app-relay.service` with
`DynamicUser`. The host holds no secret.

Set instance metadata `startup-script` to `deploy/startup.sh` on provisioning and whenever the
pins change. Deploy also installs the SHA-512-verified upstream Caddy binary on existing hosts
before validation. It restarts Caddy when the binary or configuration changes. Allow time for
certificate issuance on the first deploy.

1. **DNS.** `github-app-relay.kiloapps.io A 136.119.16.41` (DNS-only / grey cloud) in the
   `kiloapps.io` Cloudflare zone so Caddy terminates TLS directly. The legacy
   `github-relay.kiloapps.io` A record stays until cutover is proven, then remove it as a
   follow-up.
2. **Automated CI deploy (before STS).** Merges to `main` deploy automatically via the
   `deploy-github-app-relay` job in `.github/workflows/deploy-production.yml` whenever
   `services/github-app-relay`, `packages/sts-contracts`, or `packages/verify` changes, strictly
   before `deploy-workers` (so the relay is live before `services/sts` rolls out). CI authenticates
   keyless via GCP Workload Identity Federation (environment `production-github-app-relay`,
   main-only branch policy, `can_admins_bypass=false`) to
   `github-relay-deploy@kilocode.iam.gserviceaccount.com`, whose IAM grants IAP SSH (port 22) and
   OS Admin Login only on the `github-relay` instance.
3. **Manual deploy.** To run the same idempotent deploy by hand (build, SHA-256 verification on
   the VM, Caddyfile validation, `.previous` backup, atomic swap, legacy `github-relay` unit
   retirement, systemd restart, Caddy reload, loopback and HTTPS `/healthz` + `403` verification,
   automatic rollback on failure):

   ```sh
   bash services/github-app-relay/deploy/deploy.sh
   ```

4. **Verify.**

   ```sh
   curl -fsS https://github-app-relay.kiloapps.io/healthz                                                               # ok
   curl -s -o /dev/null -w '%{http_code}\n' https://github-app-relay.kiloapps.io/sts-github-app/orgs/Kilo-Org/installation   # 401
   curl -s -o /dev/null -w '%{http_code}\n' https://github-app-relay.kiloapps.io/sts-github-app/orgs/Other-Org/installation  # 403
   ```

## Rollback

- **A bad relay build:** `deploy.sh` rolls back automatically when loopback or external HTTPS
  checks fail. To roll back by hand:
  `sudo cp /opt/github-app-relay/server.mjs.previous /opt/github-app-relay/server.mjs && sudo systemctl restart github-app-relay`.
- **First Caddy migration:** deploy keeps Debian Caddy installed until the next provisioning
  run. Automatic rollback restores the Caddyfile and removes the local unit to expose Debian's
  unit. To do this manually while the package is still installed, restore the previous instance
  `startup-script` metadata, then run:
  ```sh
  sudo install -m 0644 /opt/github-app-relay/Caddyfile.previous /etc/caddy/Caddyfile
  sudo rm -f /etc/systemd/system/caddy.service && sudo systemctl daemon-reload
  sudo systemctl reenable caddy && sudo systemctl restart caddy
  ```
- **Caddy upgrade:** automatic rollback restores the previous Caddyfile and local unit, not
  the pinned binary. To revert the binary, restore the last working `deploy/startup.sh`
  (including `CADDY_VERSION`, `CADDY_SHA512` and the unit) in the repository and as instance
  metadata `startup-script`.
  Use a Caddyfile compatible with that version. On the host, run
  `sudo google_metadata_script_runner startup` and `sudo systemctl restart caddy`, then repeat
  the HTTPS checks above. Deploy saves an existing local unit as
  `/opt/github-app-relay/caddy.service.previous` before provisioning. After a successful
  migration, running `sudo google_metadata_script_runner startup` with the new metadata
  removes the Debian package without purging its configuration or certificate data.
- **Node upgrade:** update `.nvmrc` and `NODE_VERSION`/`NODE_SHA256` in `deploy/startup.sh` together
  with the matching `node-v<NODE_VERSION>-linux-x64.tar.xz` SHA-256 entry in the shared node-cache
  `.github/actions/pnpm-store/node-cache/checksums.json`, and update the single `--target=node<major>`
  flag in `services/github-app-relay/package.json`'s `scripts.build` to match the `.nvmrc` major
  (`deploy.sh` validates these pins and fails closed on drift). Then update instance metadata `startup-script`, run
  `sudo google_metadata_script_runner startup`, and `sudo systemctl restart github-app-relay`.
