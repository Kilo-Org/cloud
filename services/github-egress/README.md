# GitHub egress service

A Node service for the Kilo-owned GitHub egress on AWS. It listens on a private instance port behind
the load balancer, which terminates TLS. It authenticates the caller with a short-lived STS service
token, checks the destination against a fixed allowlist, forwards the GitHub request, and streams
the answer back. The code is deployed by the egress CloudFormation stack; this package does not
create AWS resources. The stack, its parameters and the AMI bake step are in
[deploy/aws](deploy/aws/README.md).

Customer and operator steps for a GitHub organization IP allow list, including the two
address sets and the v1 limits, are in
[GitHub IP allow lists with Kilo fixed egress](../../docs/github-ip-allow-list.md).

The request contract is shared with `@kilocode/github-egress-client`: the caller sends

```
POST https://<egress>/<caller>/api.github.com/graphql
Kilo-Egress-Authorization: Bearer <STS service token>
X-Kilo-Org: <Kilo organization UUID>
Kilo-Egress-Request-Id: <a UUID>
Authorization: <the GitHub App JWT or installation token>
```

The answer echoes `Kilo-Egress-Request-Id` when it is a UUID. The service logs and echoes its own
UUID when the value is missing or not a UUID, so a caller keeps correlation only with the default
id. A refusal carries `Kilo-Egress-Refusal` with one of the closed reasons in the client contract.

## Authentication

The token is an STS service token with audience `github-egress-rest` for `api.github.com` or
`github-egress-git` for `github.com`, and scope `<audience>:<caller>`. It is verified with
`@kilocode/verify` against `STS_ISSUERS` for the configured environment: signature, issuer, `env`,
audience, scope, lifetime and the service-token profile. The path caller must equal the token's
`client_id` and the permission part of its scope. There is **no organization claim** in the token.

A new caller needs its scope in `STS_SCOPE_REGISTRY` and a grant in its own STS policy. This service
bundles the registry, so it refuses a new scope with `scope_unknown` until it is redeployed.

The `X-Kilo-Org` header must be a UUID. It is used only in the log line and as the per-organization
limit key; it grants and denies nothing. A missing or malformed value is `400`.

## Destination allowlist

- Exact hosts: `api.github.com` and `github.com`, on port 443. The host is a path segment, never a
  header.
- Refused: an IP literal, a host with a port, a dot segment (including `%2e` forms), an encoded
  slash or backslash, a doubled separator anywhere in the path (a `//` in the query is fine), a
  fragment, and a target that is not an absolute path.
- The host is resolved on the instance with the VPC resolver. Every answer must be public; IPv4 is
  preferred because the VPC has no IPv6 route. IPv6 must be global unicast (`2000::/3`) and outside
  the special-purpose ranges. A private, loopback, link-local, metadata, documentation or mapped
  answer is refused before any connection.
- The connection is pinned to the checked address, TLS verifies the original host name, and a
  redirect is returned as it came: never followed, never with `Location`.
- Only `authorization`, `accept`, `content-encoding` (only `gzip` or `identity`), `content-type`,
  `x-github-api-version`, `if-none-match` and `if-modified-since` are forwarded. Validated W3C
  `traceparent` and `tracestate` headers are also forwarded; a malformed `traceparent` drops both,
  while a malformed `tracestate` drops only itself. `content-length` is validated against the
  request-body limit and forwarded when present. The service sets its own `User-Agent` and replaces
  the caller's. Only `content-type`, `etag`, `last-modified`, `link`, `retry-after`,
  `x-github-request-id` and `x-ratelimit-*` come back.
- Request and response bodies stream; neither is read to the end first.

## Limits

| Limit | Default | Source |
|:---|:---|:---|
| Per organization | 600 requests/minute | User decision of 2026-12-04, replacing the design's guessed 60 |
| Per caller, all its organizations | 6000 requests/minute | The design's original 10:1 caller-to-organization ratio |
| In-flight per caller | 32 | The approved design's bound, the same as the GitHub relay's |
| Streamed request | 8 MiB | The approved design's bound; configurable |
| Streamed response | 64 MiB | The approved design's bound; configurable |
| Connect / DNS / upload | 10 s | DNS, agent queueing, TCP connect, TLS and the complete upload share one budget |
| Response headers after upload | 25 s | The approved design's upstream deadline, inside the client's 40 s timeout with the 10 s connect budget and 1 s response margin |
| Request head | 10 s threshold | Node checks connections every 30 s, so an incomplete head can close after about 40 s |

The connect deadline starts before DNS and stays active through setup and the complete upload, so a
slow DNS answer or a full connection pool, stalled connect or slow upload ends with the typed 504.
The 25 s deadline starts when the upload finishes and covers the wait for response headers. The
connect budget and the upstream deadline must leave the 1 s response margin inside the client's
40 s timeout, so the process refuses to start otherwise; the caller limit must be greater than the
organization limit, and the process refuses to start otherwise. Every value is configuration. A
limit refusal is `503` with `Retry-After` and `Kilo-Egress-Refusal: egress_unavailable`, because the
client's closed reason set has no separate rate-limit member. The counters are per process, so two
instances enforce at most twice the configured value in aggregate.

## Logs

One JSON line per request on stdout (`journald`), `event: "github_egress_request"`, and one more
when the request fails or is refused, `event: "github_egress_denied"`. A line carries the time,
request id, host, method, status, duration, STS environment and, only after the token is accepted,
the caller and organization id. On a failure it also carries the closed reason plus a stable code
such as `org_malformed`, `rate_limited_org`, `tls_failed`, `response_reset`, `client_closed` or
`response_too_large`. It never carries a header, token, body, path or query string. A listen
failure writes `github_egress_listen_failed`; a later server error writes
`github_egress_server_error`; a handler throw writes `github_egress_internal_error`. The denial
event drives the CloudWatch metric filter and alarm in the CloudFormation stack; the request id
correlates the line with the caller's Axiom line. A transfer that fails the response-size cap and
then sees the caller close before the reader observes the error can write `response_too_large` and
a second `client_closed` line. No other transfer writes two denial lines.

## Configuration

Non-secret environment variables. The process refuses to start when a value is invalid and writes
`github_egress_configuration_invalid` with the variable name.

| Variable | Default | Meaning |
|:---|:---|:---|
| `GITHUB_EGRESS_PUBLIC_URL` | required | Public origin for the RFC 9728 challenge, such as `https://egress.example.com` |
| `GITHUB_EGRESS_PORT` | `8080` | The private instance port |
| `GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE` | `600` | Per-organization limit |
| `GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE` | `6000` | Per-caller limit; must be greater than the organization limit |
| `GITHUB_EGRESS_MAX_IN_FLIGHT_PER_CALLER` | `32` | Concurrent upstream exchanges per caller |
| `GITHUB_EGRESS_CONNECT_TIMEOUT_MS` | `10000` | DNS, setup (queueing, connect, TLS) and complete upload budget; plus the upstream timeout must leave 1000 ms inside the client's 40 s timeout |
| `GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS` | `25000` | Time to upstream response headers, after the upload; plus the connect timeout must leave 1000 ms inside the client's 40 s timeout |
| `GITHUB_EGRESS_MAX_REQUEST_BYTES` | `8388608` | Streamed and declared request body bound |
| `GITHUB_EGRESS_MAX_RESPONSE_BYTES` | `67108864` | Streamed response bound |

## Checks

```sh
pnpm --filter @kilocode/github-egress typecheck
pnpm --filter @kilocode/github-egress lint
pnpm --filter @kilocode/github-egress test
pnpm --filter @kilocode/github-egress build   # dist/server.mjs, the one file the host runs
```

## Known limitations

- The counts are per process. With two instances the effective per-organization and per-caller
  limits are up to twice the configured numbers; a shared counter would need a store the instance
  role does not have.
- The 8 MiB request-body cap breaks a git push whose packfile is larger. Raise
  `GITHUB_EGRESS_MAX_REQUEST_BYTES` per deployment if that flow is enabled.
- The 64 MiB response cap breaks a git clone or fetch whose packfile is larger. Raise it per
  deployment if that flow is enabled.
- The service terminates no TLS and has no public address; it is reachable only from the load
  balancer's security group. The CloudFormation stack is in [deploy/aws](deploy/aws/README.md).
- The caller supplies `X-Kilo-Org`, so an authenticated caller can choose a different organization
  per request and avoid the per-organization limit. The decision that removed the token's
  organization binding accepts this: the per-caller limit still bounds the caller, and the org
  header is never an access decision.
- `CONNECT` is not served. Node's HTTP server closes it because the service registers no listener;
  no caller uses it.
- A response that fails after its headers reach the caller, such as the size cap or an upstream
  reset, is a body read error for the client; the client's body reader stays unchanged. The service
  writes its own denial line, and routing the AWS logs to Axiom belongs to the deploy stack.
