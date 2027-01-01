# @kilocode/github-egress-client

A `fetch`-shaped client for the Kilo GitHub egress. It sends a GitHub request to the egress host,
keeps the GitHub credential and the caller's headers unchanged, and maps an egress refusal to one
closed reason. It plugs into plain `fetch` call sites and into Octokit's `request: { fetch }`
option. `createAppAuth` takes an Octokit request function instead, so wrap the client first (see
below).

The web app, git-token-service, cloud-agent-next, Cloudflare Security Sync and Security Auto
Analysis use it for an organization with the GitHub egress admin setting enabled; every other
caller stays on the direct path.

## Worker helper

The web app builds the client from its STS token source. A Worker uses the helper instead, which
reads the `GITHUB_EGRESS_ORIGIN` var and shares one service-token client per binding. Callers pass
`brokerProof` (a `BrokerProofOptions` value or getter) to mint over the `STS` service binding, or
the mutually exclusive `serviceTokens` option (for example, a fake in tests):

```ts
import { createWorkerGitHubEgressFetch } from '@kilocode/github-egress-client/worker';

const githubFetch = createWorkerGitHubEgressFetch(
  env,
  'cloudflare-security-sync',
  organizationId,
  { brokerProof, ctx }
);
```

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

Octokit's `createAppAuth` needs a request function, not a `fetch`. Build it from the client:

```ts
import { request } from '@octokit/request';
import { createAppAuth } from '@octokit/auth-app';

const octokitRequest = request.defaults({
  request: { fetch: githubFetch },
});
const auth = createAppAuth({ appId, privateKey, request: octokitRequest });
```

When the egress refuses the call, Octokit wraps the `GitHubEgressError` as the cause of its
`RequestError`; read `error.cause` for the typed reason.

## Request contract

| Part | The client sends |
|:---|:---|
| URL | `https://<egress-origin>/<caller>/<github-host>/<path>?<query>` |
| `Kilo-Egress-Authorization` | `Bearer <STS service token>` |
| `X-Kilo-Org` | the Kilo organization UUID, for egress logging and rate limits |
| `Kilo-Egress-Request-Id` | one new UUID per call |
| every other header | copied from the caller, `Authorization` included |

The client overwrites `Kilo-Egress-Authorization`, `X-Kilo-Org` and `Kilo-Egress-Request-Id` when
the caller supplies them. `Authorization` is never changed: it carries the GitHub App JWT or the
installation token.

The audience is `github-egress-rest` for `api.github.com` and `github-egress-git` for `github.com`.
The scope is `<audience>:<caller>`. Any other host, a non-https URL or a non-default port is
refused as `egress_host_denied` before a token is minted. v1 uses `X-Kilo-Org` for logging and rate
limits; the egress checks only that it is a UUID, and does not bind the STS token to it.

The client sets `redirect: 'manual'`: it never follows a redirect, and a 3xx response reaches the
caller unchanged. The caller's abort signal stays linked to the response body until the body ends,
so a cancel also stops a streamed transfer.

## Refusals and reasons

The egress puts `Kilo-Egress-Refusal: <reason>` on a refusal it produces, and echoes
`Kilo-Egress-Request-Id` with this call's id on every response, a forwarded GitHub response
included, when the id is a UUID. A caller that replaces the default id must keep the UUID form, or
the egress logs and echoes its own id and the caller's line does not correlate. The client throws
`GitHubEgressError` with one of these reasons:

| Reason | Meaning |
|:---|:---|
| `egress_auth_rejected` | the egress rejected the STS token |
| `egress_invalid_request` | the egress refused the request shape: an invalid caller segment, or a missing or malformed `X-Kilo-Org` |
| `egress_host_denied` | the destination host is not allowed (also a local host check) |
| `egress_unavailable` | no response, or a load-balancer 502/503 without this call's request id echo |
| `egress_timeout` | no response headers before `timeoutMs`, or a load-balancer 504 |
| `egress_tls_failed` | the egress could not verify TLS with GitHub |
| `egress_response_too_large` | the streamed response exceeded the egress limit |
| `egress_org_mismatch` | reserved for a future token-to-organization binding; v1 does not produce it |

A response without `Kilo-Egress-Refusal` is a GitHub response and is returned, including GitHub's
own 401, 403 and 503. A network failure is `egress_unavailable`; the caller's own abort is
re-thrown unchanged with the caller's reason. A refusal and an unmarked gateway error cancel their
response body before the typed error is thrown.

## Logs

The client writes these stable events:

| Event | When | Fields |
|:---|:---|:---|
| `github_egress_request` | one per call that reaches the egress | `egress_request_id`, `caller`, `host`, `method`, `status`, `duration_ms` |
| `github_egress_denied` | one per failure with a response or a transport error | the request fields and `reason` |
| `github_egress_client_failed` | one per local failure | `code`, validated `caller`/`host`/`method`/`egress_request_id` when known, `duration_ms` |

The client-failure codes are `egress_invalid_configuration`, `egress_invalid_request`,
`egress_token_unavailable` and `egress_sts_binding_missing`. A line never carries a header, token,
path, query, body, cause or raw input. The shared `egress_request_id` correlates the caller's line
with the egress service's log line. Logging is best effort: a throwing sink never changes the
request result.

An STS failure rethrows the original `ServiceTokenError` and writes one
`github_egress_client_failed` line with code `egress_token_unavailable`; the service-token client
and STS still own their own telemetry, and no egress request is made.

## Known limitations

- A caller request with `keepalive: true` and a body is rejected on Node after the URL rewrite,
  because the rebuilt request carries a stream body. No planned caller uses `keepalive`.
- A response that starts correctly and then breaks reaches the caller as a body read error; the
  client cannot map it to `egress_response_too_large` after the status line is sent.
- `egress_tls_failed` and `egress_response_too_large` are accepted from the refusal header; the
  client itself never produces them.
