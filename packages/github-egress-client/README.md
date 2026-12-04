# @kilocode/github-egress-client

A `fetch`-shaped client for the Kilo GitHub egress. It sends a GitHub request to the egress host,
keeps the GitHub credential and the caller's headers unchanged, and maps an egress refusal to one
closed reason. It is shaped as a request function, so it plugs into plain `fetch` call sites, an
Octokit `request.fetch` and `createAppAuth` without a second HTTP path.

Nothing imports this package yet. The callers, the egress service and the STS policy ship in later
changes.

## Use

```ts
import { createGitHubEgressFetch } from '@kilocode/github-egress-client';

const githubFetch = createGitHubEgressFetch({
  egressOrigin: 'https://egress.example.com',
  caller: 'git-token-service',
  organizationId,
  serviceTokens,
  log: line => console.log(JSON.stringify(line)),
  waitUntil: promise => ctx.waitUntil(promise), // Workers; optional elsewhere
});
```

## Request contract

| Part | The client sends |
|:---|:---|
| URL | `https://<egress-origin>/<caller>/<github-host>/<path>?<query>` |
| `Kilo-Egress-Authorization` | `Bearer <STS service token>` |
| `X-Kilo-Org` | the Kilo organization UUID |
| `Kilo-Egress-Request-Id` | one new id per call |
| every other header | copied from the caller, `Authorization` included |

The client overwrites `Kilo-Egress-Authorization`, `X-Kilo-Org` and `Kilo-Egress-Request-Id` when
the caller supplies them. `Authorization` is never changed: it carries the GitHub App JWT or the
installation token.

The audience is `github-egress-rest` for `api.github.com` and `github-egress-git` for `github.com`.
The scope is `<audience>:<caller>`. Any other host, a non-https URL or a non-default port is
refused as `egress_host_denied` before a token is minted. The `Request` constructor rejects a URL
that embeds credentials.

The client sets `redirect: 'manual'`: it never follows a redirect, and a 3xx response reaches the
caller unchanged.

## Refusals and reasons

The egress puts `Kilo-Egress-Refusal: <reason>` on a refusal it produces, and echoes
`Kilo-Egress-Request-Id` on every response, a forwarded GitHub response included. The client
throws `GitHubEgressError` with one of these reasons:

| Reason | Meaning |
|:---|:---|
| `egress_auth_rejected` | the egress rejected the STS token |
| `egress_org_mismatch` | `X-Kilo-Org` does not match the token's `org` claim |
| `egress_host_denied` | the destination host is not allowed (also a local host check) |
| `egress_unavailable` | no response, or a load-balancer 502/503 without the request id echo |
| `egress_timeout` | no response headers before `timeoutMs`, or a load-balancer 504 |
| `egress_tls_failed` | the egress could not verify TLS with GitHub |
| `egress_response_too_large` | the streamed response exceeded the egress limit |

A response without `Kilo-Egress-Refusal` is a GitHub response and is returned, including GitHub's
own 401, 403 and 503. A network failure is `egress_unavailable`; the caller's own abort is
re-thrown unchanged.

An STS failure propagates as `ServiceTokenError`: the service-token client and STS own that
telemetry, and no egress request is made.

## Logs

The client writes one `github_egress_request` line per call that reaches the egress and one
`github_egress_denied` line per failure. Each line carries `event`, `egress_request_id`, `caller`,
`host`, `method`, `status`, `reason` (denial only) and `duration_ms`. It never carries a header,
token, path, query or body. The shared `egress_request_id` correlates the caller's line with the
egress service's log line.
