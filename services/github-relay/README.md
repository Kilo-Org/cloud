# GitHub relay

A small Node service on one VM with a fixed public address. It forwards a short list of read-only
GitHub REST calls for Cloudflare Workers whose own egress the Kilo-Org IP allow list refuses.

The migration proxy (`services/migration-proxy`) is the only caller. Repository reads use the
relay when `MIGRATION_PROXY_GITHUB_RELAY_URL` is set. Staging can also opt in to installation
minting through the relay; by default the proxy mints directly at GitHub. The contents-only
proof is separate from both paths.

## Data routes

`GET` requests under a caller prefix, to the fixed origin `https://api.github.com`. It never takes
a host, scheme or port from the request. The allow-list is `src/callers.ts`:

| Prefix | STS scope | Workload | Paths (`Kilo-Org/cloud` only) |
|---|---|---|---|
| `/migration-proxy` | `github-relay:migration-proxy.read` | `migration-proxy` | `compare/<sha>...<sha or main>?per_page`, `git/trees/<sha>`, `git/blobs/<sha>`, `commits?sha&path&per_page` (path under `packages/db/src/migrations`), `commits/<sha>/pulls?per_page`, `pulls/<n>/reviews?per_page&page`, `contents/packages/db/src/migrations/...?ref=<sha>` |

Every query key is listed per path with the shape of its value; a key appears at most once.
Commit-list reads require both `sha` and `path`; contents reads require `ref`.
`test/callers.test.ts` drives the proxy's own GitHub client through the relay and checks that
every call it makes is on the list.

## How a caller authenticates

- `Kilo-Relay-Authorization: Bearer <STS token>`: an STS service token with audience
  `github-relay` and the prefix's scope. The relay verifies it with `@kilocode/verify` against the
  STS public key sets (signature, issuer, `env`, audience, scope, lifetime), then requires the
  token's workload to be the prefix's workload. The migration proxy mints it through its STS
  binding; only `migration-proxy` has the read grant in either environment. A relay 401
  evicts only the rejected STS token, so a later attempt can mint a replacement.
- `Authorization`: the caller's own GitHub installation token, with a `Bearer` or `token` scheme
  and a nonblank credential, passed to GitHub unchanged. The relay holds no GitHub credential and
  stores no token.

## What the data routes refuse

| Request | Answer |
|---|---|
| An unlisted path or prefix, a dot segment (including percent-encoded forms), an encoded slash in the URL path, or a missing required, unexpected, repeated or malformed query parameter | 403 `not_allowed` (never 404: the proxy reads a GitHub 404 as "no such commit") |
| No STS token, or a malformed, expired or wrongly signed one, another issuer or another `env` | 401 with an RFC 9728 challenge |
| A valid STS token without the prefix's audience or scope | 403 `insufficient_scope` |
| A valid STS token of another workload | 403 `caller_not_allowed` |
| The STS key set cannot be fetched and no usable copy is cached | 503 with `Retry-After` |
| Any method but `GET` | 405 |
| A request body | 400 |
| Missing or malformed GitHub `Authorization` (the relay never calls GitHub anonymously from the allowed address) | 400 |
| More than 32 GitHub calls in flight | 503 with `Retry-After: 1` |
| GitHub unreachable or slower than 25 s | 502 `upstream_unavailable` |

Only `authorization`, `accept` and `x-github-api-version` reach GitHub, with the relay's own
`User-Agent`. Only `content-type`, `etag`, `last-modified`, `link`, `retry-after`,
`x-github-request-id` and `x-ratelimit-*` come back. A GitHub redirect is passed back without its
`Location` and never followed. The migration proxy also never follows redirects on relayed reads:
it treats a 3xx response as unavailable. Only relayed reads honor `Retry-After` on a 503.

## Optional installation mint

`POST /migration-proxy/mint` accepts no query or body. With the route off it returns the same
403 as an unlisted path. With it on, the caller must present a staging STS service token for
workload `migration-proxy`, audience `github-relay` and scope `github-relay:migration-proxy.mint`,
plus an App assertion for the pinned staging App in `Authorization`. The relay sends one request
to the pinned installation, with `contents:read` and `pull_requests:read` for the migration
repository alone. It cannot mint for a different installation or accept a permission override.
It returns only the installation token and GitHub's one-hour expiry, with `Cache-Control: no-store`.
There is no redirect, direct fallback or credential logging. The read and proof scopes do not
authorize this route.

The route and the proxy opt-in are unset by default. After a separately approved rollout, set
`RELAY_MIGRATION_PROXY_MINT=staging` on the relay and `MIGRATION_PROXY_GITHUB_RELAY_MINT=staging`
on the staging proxy. Roll back the CI gate to its direct database path before disabling the
mint route or removing the proxy opt-in. The GitHub organization allow list does not change.

Production uses the same normal endpoint with its own STS verifier and separately configured
App and installation. The assertion must name that App; the relay still pins the repository
and permissions. Supplying the production pins does not enable the staging proof route.

## Optional staging mint proof

`POST https://github-relay.kiloapps.io/migration-proxy/mint-proof` is a separate control route. The
exact path takes no query or body. With proof disabled it returns the same 403 as an unlisted path.
When enabled, it requires a staging STS service token for workload `migration-proxy`, audience
`github-relay` and scope `github-relay:migration-proxy.mint-proof` in `Kilo-Relay-Authorization`.
The existing read scope cannot authorize this POST; the proof scope cannot authorize data GETs.

`Authorization` must be a short-lived RS256 App assertion naming App `5952011`. Local checks are
structural only; GitHub verifies the signature and whether the App owns installation `186479258`.
The relay makes one HTTPS POST to that installation at `api.github.com`. It sends the assertion and
fixed headers, but never the STS token or other caller headers. The fixed body is
`{"repository_ids":[1145038391],"permissions":{"contents":"read"}}`. It never retries or follows
redirects. Both mint routes accept at most 4 KiB per authorization header and admit only one
upstream mint per route at a time. Only an authenticated request with an accepted App assertion
can take that slot. The 10-second deadline covers verification and the GitHub response, which
is capped at 32 KiB. If the deadline elapses or the caller disconnects during verification,
no GitHub request is sent.

Only a GitHub 201 explicitly reporting the selected `Kilo-Org/cloud` repository (ID `1145038391`)
and `contents:read`, with at most implicit `metadata:read`, can yield a 201. The response is
`Cache-Control: no-store` and contains only `token` and `expires_at`. Provider failures and invalid
replies get a generic 502. Logs contain an outcome, never the assertion, token, headers or body.

**Hold:** The scope is registered but not granted by this change, and no deployment opts in. Keep
the flag unset pending review, merge, and separate authorization for the exact proof execution path.
For that proof only, verify the relay still uses its approved allowlisted egress and verify the
comparison host is outside the allowlist. A pass requires this exact mint through the relay, one
GET via an existing Git blob data route for a pinned, verified public-equivalent file, and an explicit
IP allowlist refusal of the same contents-only mint from the confirmed off-list host. A generic
transport failure is not that refusal. Record outcomes only, not credentials or file contents. This
proof does not activate staging migrations or alter their normal mint permissions; leave the proof
off outside the separately approved execution.

## Logs

One JSON line per request on stdout (journald): time, method, route name (`tree`, `compare`, ...),
caller workload, STS environment, status, refusal reason and duration. Never a path parameter,
query, header, token or body. `GET /healthz` answers `ok` without credentials and without a log
line. Caddy keeps no access log.

```sh
sudo journalctl -u github-relay --since -1h
```

## Configuration

Non-secret environment variables (neither mint flag is set by `deploy/github-relay.service`):

| Variable | Default | Meaning |
|---|---|---|
| `RELAY_STS_ENVIRONMENTS` | `staging,production` | STS environments whose tokens it accepts (the unit sets `staging`) |
| `RELAY_PUBLIC_URL` | `https://github-relay.kiloapps.io` | Its public origin, for the 401 challenge |
| `RELAY_PORT` | `8080` | The loopback port Caddy proxies to |
| `RELAY_MIGRATION_PROXY_MINT` | unset (off) | Only `staging` enables the normal route, and only with a staging STS verifier. |
| `RELAY_MIGRATION_PROXY_PRODUCTION_APP_ID`, `RELAY_MIGRATION_PROXY_PRODUCTION_INSTALLATION_ID` | unset (off) | Both distinct production pins and the production STS verifier are required to enable normal production minting. |
| `RELAY_MIGRATION_PROXY_MINT_PROOF` | unset (off) | Only the exact value `staging` opts in, and only when a staging STS verifier is configured. Requires a separately approved proof and STS grant. |

## Checks

```sh
pnpm --filter github-relay typecheck
pnpm --filter github-relay lint
pnpm --filter github-relay test
pnpm --filter github-relay build   # dist/server.mjs, the one file the host runs
```

## Deploy

The host is an e2-micro VM `github-relay` in project `kilocode`, zone `us-central1-a`, with the
reserved regional address `<relay-ip>` (`migration-proxy-github-relay`, us-central1, Premium
tier) as its own external address. Debian 12, no service account, Shielded VM, OS Login. Caddy
terminates TLS on 443; the relay listens on `127.0.0.1:8080` under systemd with `DynamicUser`.
The host holds no secret. Cost: about $10 a month (about $4 with the free e2-micro).

Steps 1 and 2 are organisation and DNS settings; the rest are GCP commands from the repository
root. `<relay-ip>` is the reserved address `migration-proxy-github-relay`; read it with
`gcloud compute addresses describe migration-proxy-github-relay --region=us-central1 --project=kilocode --format='value(address)'`.

1. **Allow list.** An organisation owner adds `<relay-ip>/32` to the Kilo-Org IP allow list
   (organisation settings, Authentication security, IP allow list), description
   `migration-proxy github relay (kilocode GCP)`, enabled. Nothing else on that page changes.
2. **DNS.** A DNS-only (grey cloud) record `github-relay.kiloapps.io A <relay-ip>` in the
   `kiloapps.io` Cloudflare zone. Workers cannot fetch an IP literal, so the relay needs a name;
   DNS-only, so Caddy holds the certificate and no Cloudflare proxy sits in front of it.
3. **Firewall.** The VM's own tag `github-relay` gets HTTPS from anywhere (the Worker egress is
   Cloudflare-wide, and Let's Encrypt validates on 443 too), SSH from the IAP range only, and
   nothing else: the deny rule outranks the project's default rules, `default-allow-ssh` included.

   ```sh
   gcloud compute firewall-rules create github-relay-allow-https --project=kilocode \
     --network=default --direction=INGRESS --priority=800 --action=ALLOW --rules=tcp:443 \
     --source-ranges=0.0.0.0/0 --target-tags=github-relay
   gcloud compute firewall-rules create github-relay-allow-iap-ssh --project=kilocode \
     --network=default --direction=INGRESS --priority=800 --action=ALLOW --rules=tcp:22 \
     --source-ranges=35.235.240.0/20 --target-tags=github-relay
   gcloud compute firewall-rules create github-relay-deny-ingress --project=kilocode \
     --network=default --direction=INGRESS --priority=900 --action=DENY --rules=all \
     --source-ranges=0.0.0.0/0 --target-tags=github-relay
   ```

4. **The VM.**

   ```sh
   gcloud compute instances create github-relay --project=kilocode --zone=us-central1-a \
     --machine-type=e2-micro --image-family=debian-12 --image-project=debian-cloud \
     --boot-disk-size=10GB --boot-disk-type=pd-standard \
     --address=migration-proxy-github-relay --network-tier=PREMIUM --tags=github-relay \
     --no-service-account --no-scopes \
     --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
     --metadata=enable-oslogin=TRUE \
     --metadata-from-file=startup-script=services/github-relay/deploy/startup.sh
   ```

   The startup script installs Caddy (Debian) and Node (nodejs.org, pinned version and SHA-256)
   on every boot if missing, and starts the relay once its files are in place.
5. **The relay.** Build and record the SHA-256 of the three files; copy them into a fresh
   directory only the deployer can write; check the sums there before anything is installed:

   ```sh
   pnpm --filter github-relay build
   SUMS=$(cd services/github-relay && shasum -a 256 dist/server.mjs deploy/Caddyfile \
     deploy/github-relay.service | sed 's#  .*/#  #')
   printf '%s\n' "$SUMS"   # keep with the deploy record
   gcloud compute ssh github-relay --project=kilocode --zone=us-central1-a --tunnel-through-iap \
     --command='rm -rf ~/github-relay-deploy && mkdir -m 0700 ~/github-relay-deploy'
   gcloud compute scp --project=kilocode --zone=us-central1-a --tunnel-through-iap \
     services/github-relay/dist/server.mjs services/github-relay/deploy/Caddyfile \
     services/github-relay/deploy/github-relay.service github-relay:github-relay-deploy/
   gcloud compute ssh github-relay --project=kilocode --zone=us-central1-a --tunnel-through-iap \
     --command="set -e
       cd ~/github-relay-deploy
       printf '%s\n' '$SUMS' | sha256sum --check --strict
       sudo install -m 0644 Caddyfile /etc/caddy/Caddyfile
       sudo install -m 0644 github-relay.service /etc/systemd/system/github-relay.service
       if [ -f /opt/github-relay/server.mjs ]; then sudo cp /opt/github-relay/server.mjs /opt/github-relay/server.mjs.previous; fi
       sudo install -m 0644 server.mjs /opt/github-relay/server.mjs
       sudo systemctl daemon-reload
       sudo systemctl enable github-relay
       sudo systemctl restart github-relay
       sudo systemctl reload caddy
       rm -rf ~/github-relay-deploy"
   ```

6. **Check.** TLS and the process, then the refusals, from any machine:

   ```sh
   curl -fsS https://github-relay.kiloapps.io/healthz                     # ok
   curl -s -o /dev/null -w '%{http_code}\n' \
     https://github-relay.kiloapps.io/migration-proxy/repos/Kilo-Org/cloud/git/trees/$(git rev-parse HEAD)   # 401
   curl -s -o /dev/null -w '%{http_code}\n' https://github-relay.kiloapps.io/repos/Kilo-Org/cloud   # 403
   ```

7. **Uptime check and alert.** One HTTPS check of `/healthz`, then an alert policy on it:

   ```sh
   gcloud monitoring uptime create github-relay-healthz --project=kilocode \
     --resource-type=uptime-url --resource-labels=host=github-relay.kiloapps.io,project_id=kilocode \
     --protocol=https --path=/healthz --validate-ssl=true --period=5 --timeout=10 \
     --matcher-type=contains-string --matcher-content=ok
   ```

   In Cloud Monitoring, Uptime checks, `github-relay-healthz`, Create alert: notify the team's
   channel when the check fails for 5 minutes. A failed certificate renewal fails the check too.
8. **Staging.** Merge the STS grant and proxy change; set `MIGRATION_PROXY_GITHUB_RELAY_URL`
   to `https://github-relay.kiloapps.io/migration-proxy` in the proxy's staging vars and deploy it.
   Before the proof run, separately review and merge a staging-only re-land of the proxy CI switch
   ([#13009](https://github.com/Kilo-Org/cloud/pull/13009) was reverted by
   [#13033](https://github.com/Kilo-Org/cloud/pull/13033)). Run a staging migration through the
   actual `db-gate` job in `.github/workflows/deploy-staging.yml` on `main`, the workflow pinned
   by the `ci-db-migrate-staging` STS policy. Record the successful proxy migration and a matching
   authenticated relay log with caller `migration-proxy`, environment `staging` and a successful
   GitHub response. A green direct Drizzle run or a health check is not proof.

## Production

Only after the staging proof passes and production rollout is approved: deploy the production
read and mint grants in `services/sts/policy/migration-proxy.yaml`. On the relay, configure
`RELAY_STS_ENVIRONMENTS=staging,production` and the pins for the dedicated production App
installed only on the migration repository, then redeploy the relay (step 5). After verifying
the relay and STS grant, configure the proxy's production read URL and normal mint opt-in
in the separately approved cutover. Do not enable the staging proof for production.

## Rotation

- **TLS:** Caddy renews the Let's Encrypt certificate itself, about 30 days before it expires; the
  uptime check validates it.
- **Tokens:** none on the host. The installation token belongs to the proxy (about an hour); the
  STS token is short-lived. The relay refetches the STS key sets by itself (every few minutes, and
  on an unknown `kid`), so an STS key rotation needs nothing here.
- **The address:** to move to a new address, reserve it, add it to the allow list first, attach it
  to the VM, change the DNS record, wait for the old record's TTL, then remove the old allow-list
  entry and release the old address.
- **Caddy:** Debian security updates install themselves (`unattended-upgrades`), Caddy included.
  Debian 12 ships Caddy 2.6; if a newer Caddy is ever needed, Caddy's official apt repository
  (`https://dl.cloudsmith.io/public/caddy/stable/`, signed) replaces the Debian package, and
  `startup.sh` then names that repository and its key.
- **Node:** a new release (security or `.nvmrc` bump) is one change and one redeploy:
  1. set `NODE_VERSION` to the `.nvmrc` release and `NODE_SHA256` to the
     `node-v<version>-linux-x64.tar.xz` line of that release's `SHASUMS256.txt` (whose signature
     the Node release keys verify);
  2. run the relay's checks on that Node release;
  3. update the instance metadata
     (`gcloud compute instances add-metadata github-relay --zone=us-central1-a --metadata-from-file=startup-script=services/github-relay/deploy/startup.sh`)
     and rerun it on the VM (`sudo google_metadata_script_runner startup`); it replaces `/opt/node`
     only after the checksum matches;
  4. `sudo systemctl restart github-relay`, then the checks of step 6.

## Rollback

- **A bad relay build:** put the previous file back and restart:
  `sudo cp /opt/github-relay/server.mjs.previous /opt/github-relay/server.mjs && sudo systemctl restart github-relay`.
- **CI migrations through the proxy failing:** revert the pull request that switched that
  environment's migration path to the proxy, so CI migrates the old way again. Emptying
  `MIGRATION_PROXY_GITHUB_RELAY_URL` is not a rollback: the proxy's reads then go straight to
  GitHub, which the allow list refuses.
- **Remove the relay:** first take every caller off it (above), then delete the VM, its three
  firewall rules, the DNS record and the allow-list entry, release the address
  (`gcloud compute addresses delete migration-proxy-github-relay --region=us-central1`), and
  remove the STS grant.

## Adding a caller

One row in `CALLERS` (`src/callers.ts`) with its own prefix, scope, workload and paths; the scope
registered in `STS_SCOPE_REGISTRY` (`@kilocode/sts-contracts`) under the `github-relay` audience;
a grant in that caller's STS policy; and a test that drives its client through `matchTarget`.
