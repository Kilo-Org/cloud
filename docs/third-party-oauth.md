# Connect a third-party app to Kilo with OAuth 2.1

This guide is for an external app that wants to act for a user's Kilo account and call Kilo's AI
Gateway. Instead of asking the user to create and paste an API key, your app sends the user through
an OAuth 2.1 authorization flow and receives short-lived access tokens for:

- `kilo-gateway:inference` (run AI Gateway inference and read available models)
- `kilo-gateway:profile.read` (optional: read the connected account name, email, consented
  organization name, and credit balance via `GET /api/v1/profile`)

What you get:

- A standard Authorization Code flow with PKCE (`S256`). No client secret, no dynamic client
  registration, and no app review step.
- Access tokens valid for 600 seconds, and a rotating refresh token valid for up to 30 days of
  inactivity.
- The user's own consent. They pick the organization the app acts for (when they belong to one) and
  can withdraw access at any time at <https://uts.kiloapps.io/signin/apps>.

There is nothing to register. Your `client_id` is the HTTPS URL of a JSON file you host, called a
Client ID Metadata Document (CIMD). Kilo fetches that file when a user starts the flow.

## Flow at a glance

1. Host a Client ID Metadata Document at a stable HTTPS URL. Use that URL as your `client_id`.
2. Send the user's browser to the authorization endpoint with PKCE `S256`, your scope, and your
   resource indicator.
3. The user signs in to Kilo and approves your app, choosing a personal or organization account.
4. Kilo redirects back to your `redirect_uri` with a single-use `code` and the `iss` parameter.
5. Exchange the code at the token endpoint for an access token and a refresh token.
6. Call the AI Gateway with `Authorization: Bearer <access_token>`.
7. Refresh before the access token expires. Refresh tokens rotate on every use.
8. Revoke the refresh token when the user disconnects.

## 1. Discovery endpoints

All endpoints below are live in production. Every URL is canonical: send them exactly as written.

| Document | URL |
|---|---|
| Authorization server metadata (RFC 8414) | `https://uts.kiloapps.io/.well-known/oauth-authorization-server` |
| AI Gateway protected resource metadata (RFC 9728) | `https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource` |
| Signing keys (JWKS) | `https://uts-feed.kiloapps.io/.well-known/jwks.json` |
| User consent management UI | `https://uts.kiloapps.io/signin/apps` |

The authorization server metadata reports, among other things:

| Field | Value |
|---|---|
| `issuer` | `https://uts.kiloapps.io` |
| `authorization_endpoint` | `https://uts.kiloapps.io/authorize` |
| `token_endpoint` | `https://uts.kiloapps.io/token` |
| `revocation_endpoint` | `https://uts.kiloapps.io/revoke` |
| `introspection_endpoint` | `https://uts.kiloapps.io/introspect` |
| `device_authorization_endpoint` | `https://uts.kiloapps.io/device_authorization` |
| `response_types_supported` | `["code"]` |
| `code_challenge_methods_supported` | `["S256"]` |
| `token_endpoint_auth_methods_supported` | `["none", "private_key_jwt"]` |
| `client_id_metadata_document_supported` | `true` |
| `authorization_response_iss_parameter_supported` | `true` |

`private_key_jwt` belongs to Kilo's own web client. Your app is a public client and uses `none`.

The AI Gateway metadata names the resource and its authorization server:

```json
{
  "resource": "https://ai-gateway.kilo.ai",
  "authorization_servers": ["https://uts.kiloapps.io"],
  "scopes_supported": ["kilo-gateway:inference", "kilo-gateway:profile.read"],
  "bearer_methods_supported": ["header"]
}
```

Each supported inference endpoint also has its own metadata document, at the same path with the
endpoint path appended. For example,
`https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource/api/v1/chat/completions` reports
`"resource": "https://ai-gateway.kilo.ai/api/v1/chat/completions"`. When an inference request reaches
the gateway without an `Authorization` header, the `401` response carries
`WWW-Authenticate: Bearer resource_metadata="<that URL>"`, so a client can discover the flow from a
refused call alone.

### Scope and resource

| Item | Value |
|---|---|
| Scopes | `kilo-gateway:inference` (inference + models), `kilo-gateway:profile.read` (optional account/org/balance read) |
| Resource indicator (`resource`) | `https://ai-gateway.kilo.ai` |
| Token audience (`aud` claim) | `kilo-gateway` |

When requesting both scopes (`scope=kilo-gateway:inference kilo-gateway:profile.read`), UTS mints
one access token per scope in `issued_tokens`, sorted alphabetically. Because
`kilo-gateway:inference` sorts before `kilo-gateway:profile.read`, the top-level `access_token`
carries `kilo-gateway:inference`, and your app picks the `kilo-gateway:profile.read` entry from
`issued_tokens` when calling `GET /api/v1/profile`.

### Browser apps (CORS)

Stateless OAuth discovery and token endpoints on `uts.kiloapps.io`
(`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/token`,
`/revoke`, `/introspect`, `/device_authorization`), JWKS on `uts-feed.kiloapps.io`
(`/.well-known/jwks.json`), and public routes on `ai-gateway.kilo.ai` (`/api/v1/*`, `/api/v1beta/*`,
`/.well-known/oauth-protected-resource*`, excluding `/api/v1/internal/*`) send
`Access-Control-Allow-Origin: *` and handle `OPTIONS` preflights. Browser-only SPAs can exchange
tokens, refresh tokens, read `/api/v1/profile`, and call inference endpoints directly without a
proxy.

The `resource` parameter (RFC 8707) is optional but recommended: send `https://ai-gateway.kilo.ai`.
The exact endpoint URL, such as `https://ai-gateway.kilo.ai/api/v1/chat/completions`, is also
accepted, as is `urn:kilo:service:kilo-gateway`. Any other value, or a scope a resource does not
belong to, is refused with `invalid_target`.

## 2. Publish a Client ID Metadata Document

Your `client_id` is an HTTPS URL that returns a JSON document describing your app. Kilo fetches the
document when a user starts the flow, checks that the document names the same URL, and caches it
according to your HTTP cache headers. There is no registration API and no `client_secret`.

### Example document

Host this at, for example, `https://app.example.com/oauth/client.json`, and use that exact URL as
`client_id`:

```json
{
  "client_id": "https://app.example.com/oauth/client.json",
  "client_name": "Example Assistant",
  "redirect_uris": ["https://app.example.com/oauth/callback"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

The document is a JSON object. Unknown members are allowed and ignored, so you can keep fields for
other ecosystems. Kilo reads these members:

| Member | Required | Rules |
|---|---|---|
| `client_id` | Yes | The exact URL of this document. A mismatch refuses the client. |
| `client_name` | Yes | 1 to 200 characters of plain text, no control characters. Shown on the consent screen. |
| `redirect_uris` | Required for the authorization code flow | Up to 32 exact URIs, each at most 2048 characters. See the redirect rules below. |
| `grant_types` | No | Permitted values: `authorization_code`, `refresh_token`, `urn:ietf:params:oauth:grant-type:device_code`. Must contain `authorization_code` or the device-code URN. When omitted, `authorization_code` is assumed. |
| `response_types` | No | If present, exactly `["code"]`. |
| `token_endpoint_auth_method` | No | If present, exactly `"none"`. |

A document that carries `client_secret` or `client_secret_expires_at` is refused: this server does
not issue shared secrets.

If you omit `grant_types`, the authorization code flow is enabled. Declaring
`["authorization_code", "refresh_token"]` is the clearest form.

### Redirect URI rules

Every entry is matched as an exact string, so register the exact URL your app sends. The value must
be in canonical form: no fragment, no user info, and exactly the serialized URL (no default port,
no extra slash).

| Kind | Accepted form |
|---|---|
| HTTPS | Any exact `https://` URL, for example `https://app.example.com/oauth/callback`. |
| Loopback | `http://127.0.0.1:<port>/<path>` or `http://localhost:<port>/<path>`. `[::1]` is refused. |
| Native app scheme | A private-use scheme such as `com.example.app:/oauth/callback` or `myapp://callback`. |

Refused schemes: `javascript:`, `data:`, `file:`, `blob:`, `about:`, `vbscript:`,
`filesystem:`, `ftp:`, `ws:`, `wss:`, `mailto:`.

### Where the document is hosted

The URL itself is validated before any fetch. It must satisfy every rule below, otherwise the
client is refused and nothing is fetched:

| Rule | Detail |
|---|---|
| Scheme | `https` only. |
| Port | None. A URL naming a port is refused; `https://host:443/...` is also not canonical. |
| Path | Required. The root path `/` is refused. No query and no fragment. |
| User info | None. No `user:password@` part. |
| Host | A DNS name of at least two labels. No IP address, no `localhost`, and no `.local`, `.internal`, `.localhost` or `.home.arpa` name. |
| Canonical form | The URL must serialize to exactly the string you use as `client_id`. |
| Length | At most 2048 characters. |

The document host must be publicly reachable from the internet. A document behind a VPN, an
intranet, or basic authentication cannot be fetched.

The response must satisfy every rule below:

| Rule | Detail |
|---|---|
| Status | `200`. A `3xx` redirect is not followed and refuses the client. |
| Content type | `application/json`, or any `application/*+json` type. Parameters such as `charset=utf-8` are allowed. |
| Encoding | UTF-8. A leading byte order mark is stripped. |
| Size | At most 8 KiB of body. A larger `Content-Length` is refused without reading the body. |
| Time | The whole request, headers and body, must finish within 5 seconds. |
| Request | Kilo sends `GET` with `Accept: application/json`, and `If-None-Match: <etag>` when revalidating a cached copy. |
| Revalidation | A `304 Not Modified` keeps the cached copy when Kilo sent an `If-None-Match`. A `304` without a conditional request is refused. |

### Caching

Kilo caches the document for the time your response asks for. This sets how quickly a change to your
document, such as a new redirect URI, takes effect.

| `Cache-Control` | Cache time |
|---|---|
| `max-age=<seconds>` | Clamped to 300 seconds minimum and 86400 seconds (24 hours) maximum. |
| `no-store` or `no-cache` | 300 seconds. |
| None | 3600 seconds (1 hour). |

Send `Cache-Control: max-age=300` while you are changing redirect URIs, and a longer value in
steady state. Setting a strong `ETag` lets Kilo revalidate a stale copy with a conditional request
instead of downloading the document again. An `ETag` longer than 256 characters is ignored, so Kilo
then downloads the whole document on revalidation.

A document change never breaks existing grants, but a new redirect URI is only accepted after the
cached copy expires.

### Failure behavior and retries

Kilo fetches your document on the user's authorization request, so a broken document shows up as a
failed sign-in attempt, not as a background error.

| Situation | What the user gets |
|---|---|
| Document missing, not JSON, too large, invalid, or naming another `client_id` | `401 invalid_client` with a sanitized `error_description` naming the validation failure (blocked clients still answer `unknown client`). |
| Document host answers `5xx`, `429`, `408`, times out, or the connection fails | `503 temporarily_unavailable` with `Retry-After`. Retryable. |
| Document host redirects | `401 invalid_client`. Redirects are never followed. |
| Too many new clients from one network, or Kilo's own fetch budget is spent | `429 temporarily_unavailable` with `Retry-After`. Retryable. |

Kilo limits how often it fetches a failing document. After the first failure it waits 60 seconds
before trying that `client_id` again in the same instance; each further consecutive failure doubles
the wait, up to one hour, and the remembered refusal is served for the whole window. A cached,
working document costs no fetch. Plan for the case where a user retries right after you fixed a
document: the retry still sees the remembered refusal, for a minute after the first failure and for
as long as an hour after a run of them.

## 3. Start authorization

Send the user's browser to:

```text
GET https://uts.kiloapps.io/authorize
```

### Request parameters

| Parameter | Required | Value |
|---|---|---|
| `response_type` | Yes | `code` |
| `client_id` | Yes | Your Client ID Metadata Document URL, exactly as published. |
| `redirect_uri` | Yes | One of the URIs in your document, exactly. |
| `scope` | Yes | `kilo-gateway:inference` |
| `resource` | Recommended | `https://ai-gateway.kilo.ai` |
| `code_challenge` | Yes | `BASE64URL(SHA256(ASCII(code_verifier)))`, 43 characters. |
| `code_challenge_method` | Yes | `S256` |
| `state` | Recommended | A fresh unpredictable value per attempt, at most 1024 characters, returned unchanged on the callback. |
| `org` | No | A Kilo organization UUID to preselect on the consent screen, used when the user has no earlier active organization consent for your app. |

Every parameter may appear at most once, except `resource`, which may repeat. A parameter sent
without a value counts as absent.

Generate a fresh `code_verifier` of 43 to 128 characters from `[A-Za-z0-9._~-]` for each
authorization attempt:

```bash
CODE_VERIFIER=$(openssl rand -base64 64 | tr -d '=+/\n' | cut -c1-64)
CODE_CHALLENGE=$(printf %s "$CODE_VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A \
  | tr '+/' '-_' | tr -d '=')
STATE=$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=')
```

A complete authorization URL, built from the challenge and state above in the same shell:

```bash
AUTHORIZE_URL="https://uts.kiloapps.io/authorize?response_type=code\
&client_id=https%3A%2F%2Fapp.example.com%2Foauth%2Fclient.json\
&redirect_uri=https%3A%2F%2Fapp.example.com%2Foauth%2Fcallback\
&scope=kilo-gateway%3Ainference&resource=https%3A%2F%2Fai-gateway.kilo.ai\
&code_challenge=$CODE_CHALLENGE&code_challenge_method=S256&state=$STATE"
printf '%s\n' "$AUTHORIZE_URL"
```

Store `STATE` next to the `CODE_VERIFIER` of the same attempt, one pair per authorization attempt.
On the callback, compare the returned `state` with the stored value, reject a mismatch, and consume
the pair so it cannot be replayed. A `state` reused across attempts lets a callback for one attempt
complete another.

Do not send:

- `dpop_jkt`. DPoP is available to Kilo's own clients only; a third-party request that carries this
  parameter is refused with `400 invalid_request`.
- `client_secret`, a `client_assertion`, or any other client authentication. Your client is public
  and identifies itself with `client_id` alone.

### What the user sees

After signing in to Kilo, the user sees a consent page showing your `client_name`, the metadata URL
the app is "registered at", the exact `redirect_uri`, the organization, and one checkbox per scope
with this text:

> Run AI requests as you, using models, routers, and provider keys available to you or your
> organization. This may spend Kilo credits or incur provider charges.

Consent is remembered per account, app, organization and scope set. A later request with the same
client, organization and scopes completes without showing the page again.

The organization picker appears when the user belongs to an organization and the requested scopes
allow a choice. It preselects the organization of the user's most recent active consent for your app,
even when you send a different `org`; only when the account holds no active organization consent for
your app does `org` decide the preselection. The user can always change the selection on the page.
Treat `org` as a preselection and not as a binding request: when your app needs a specific
organization, read the issued token's `org` claim, or ask the user to pick that organization on the
page.

Approving is a sensitive action, and the page handles all of it. A plain `Allow` completes the
request without another passkey check in any of these cases:

- the browser sign-in is less than 10 minutes old;
- this browser session already passed a passkey gate step-up in the last 10 minutes;
- the approved organization already holds an active consent for your app with the exact requested
  scope set.

When the request arrives, Kilo skips the consent page entirely if the request's organization already
holds an active consent covering the requested scopes (including a broader scope set). Once the
consent page is shown, plain `Allow` bypasses the passkey prompt and reuses an existing consent on
`POST` only when the selected organization holds an active consent with the exact requested scope
set.

Otherwise the page says the sign-in is stale and labels its button `Allow with passkey`: one click
runs the passkey check and then submits the form. On a browser that cannot run that check for this
page's relying-party domain (no related-origin passkey support), or for an account with no registered
passkey, the button is hidden or disabled. The user recovers by signing in again, which puts the
sign-in inside the 10-minute window, or by adding a passkey in their Kilo account settings first.

A loopback or private-use-scheme callback adds one page, and only when Kilo reuses an existing
consent. In that case the browser lands on a "Continue to the app" page and the hand-off completes
only on that page's same-origin form post. A first consent shows no such page: `Allow` on the consent
page posts directly and the response is the redirect to your `redirect_uri`.

RFC 8252 section 8.6 asks for that same-origin gesture because a `GET` to a loopback port or a
private-use scheme can be set off without the user (a page load, an image, a link), so an automatic
redirect would deliver the authorization code to whichever local listener or scheme handler answers.
The confirmation page makes delivery an explicit action of the page in front of the user. It does not
prove which local app owns the port or the scheme; PKCE and your `state` check are what bind the code
to your app.

### Errors on the authorization request

Every check on the request itself runs before the sign-in and consent hand-off, and answers with a
JSON `400`, `401`, `405`, `429` or `503` response. Nothing is redirected, so your app never receives
an error through `redirect_uri` for a request Kilo refused. That keeps a broken metadata document or
a bad parameter from turning the authorization endpoint into an open redirector.

| Error | Status | Cause |
|---|---|---|
| `invalid_request` | 400 | A missing or repeated `client_id` or `redirect_uri`; a missing, repeated or malformed `code_challenge` or `code_challenge_method`; a repeated `state`, a `state` over 1024 characters, a repeated or malformed `org`; or a `dpop_jkt` on a third-party client. |
| `invalid_request` | 400 | `redirect_uri` is not one of your registered URIs. |
| `invalid_client` | 401 | A `client_id` that is not an HTTPS document URL, or your document could not be fetched or is invalid. |
| `unsupported_response_type` | 400 | `response_type` is not `code`. |
| `invalid_scope` | 400 | `scope` is empty, repeated, malformed, names more than 8 scopes, or names a scope your client may not hold. |
| `invalid_target` | 400 | `resource` names no Kilo service, or a scope's audience is not among the named resources. |
| `unauthorized_client` | 400 | Your document does not enable the authorization code grant. |
| `temporarily_unavailable` | 503 | Your document host failed or timed out. Retry after `Retry-After`. |
| `temporarily_unavailable` | 429 | Too many new clients from the user's network, or the fetch budget is spent. Retry after `Retry-After`. |
| `invalid_request` | 405 | The method is neither `GET` nor `POST`. |

Once the browser is inside the sign-in and consent hand-off, Kilo answers the browser, not your app:
a failure there renders an HTML page for the user and never JSON or a redirect. That covers an
unavailable identity store (`503`), a form post from another origin (`403`), a passkey requirement
the session cannot satisfy (`403`), a malformed form body (`400`), a sign-in request too long to
resume (`400`), and an unticked required scope box (`400`). For inference requests, a missing or
mismatched confirmation field is not an error page: Kilo re-renders the consent page, or the
"Continue to the app" page, with `200` under the current session (pinned-organization scopes instead
return `access_denied`). Your app sees none of these HTML responses; the browser does.

After the user acts, errors return to your `redirect_uri` as query parameters with `state` and `iss`:
`access_denied` (the user denied, or the requested organization binding cannot be minted),
`invalid_scope` (the approved organization cannot carry a requested scope), `temporarily_unavailable`
or `server_error`.

## 4. Handle the callback and exchange the code

### Verify the callback

Kilo redirects to your `redirect_uri` with `302` and `Cache-Control: no-store`, adding these query
parameters:

| Parameter | Meaning |
|---|---|
| `code` | The single-use authorization code. |
| `state` | Your `STATE`, unchanged. Compare it with the value stored for this attempt, reject a mismatch, and consume it so the callback cannot be replayed. |
| `iss` | `https://uts.kiloapps.io`. Reject the callback when it differs (RFC 9207). |

A denial or a post-consent error arrives as `error` and `error_description` instead of `code`, plus
`state` and `iss`.

The code lives 60 seconds and can be redeemed once.

### Exchange the code

```text
POST https://uts.kiloapps.io/token
Content-Type: application/x-www-form-urlencoded
```

| Form field | Required | Value |
|---|---|---|
| `grant_type` | Yes | `authorization_code` |
| `client_id` | Yes | Your Client ID Metadata Document URL. |
| `code` | Yes | The `code` from the callback. |
| `redirect_uri` | Yes | Exactly the URI you sent to `/authorize`. |
| `code_verifier` | Yes | The verifier behind your `code_challenge`. |

```bash
CODE='the code from the callback query'
curl -sS https://uts.kiloapps.io/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "client_id=https://app.example.com/oauth/client.json" \
  --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=https://app.example.com/oauth/callback" \
  --data-urlencode "code_verifier=$CODE_VERIFIER"
```

The snippet reuses `CODE_VERIFIER` from step 3, so keep both in one shell session.

Send no `Authorization` header and no client secret. An unknown `client_id` is refused, and there is
no other client authentication. Send no `DPoP` header; a third-party token request that carries one
is refused with `400 invalid_request`.

The body must be at most 16 KiB of `application/x-www-form-urlencoded`.

### Response

A successful exchange answers `200` with a JSON body and `Cache-Control: no-store`:

```json
{
  "access_token": "eyJhbGciOiJFZERTQSIsInR5cCI6ImF0K2p3dCIsImtpZCI6Ii4uLiJ9...",
  "token_type": "Bearer",
  "expires_in": 600,
  "scope": "kilo-gateway:inference",
  "issued_tokens": [
    {
      "access_token": "eyJhbGciOiJFZERTQSIsInR5cCI6ImF0K2p3dCIsImtpZCI6Ii4uLiJ9...",
      "token_type": "Bearer",
      "expires_in": 600,
      "audience": "kilo-gateway",
      "scope": "kilo-gateway:inference"
    }
  ],
  "refresh_token": "0Yb1m...R4kQ",
  "refresh_token_expires_in": 2592000
}
```

The top-level members describe the first token in `issued_tokens`. One call mints at most 8 tokens,
one scope each; with a single scope the list holds one entry. `refresh_token` and
`refresh_token_expires_in` are always present on a code exchange.

`refresh_token_expires_in` is the number of seconds until the refresh token expires, capped by the
grant's hard lifetime.

### Token endpoint errors

Every error is JSON `400`, `401`, `405`, `429`, `500` or `503` with `Cache-Control: no-store`.

| Error | Status | Cause |
|---|---|---|
| `invalid_request` | 400 | Wrong content type, a missing or repeated field, or a malformed `code_verifier` (must be 43 to 128 of `A-Za-z0-9._~-`). |
| `invalid_request` | 405 | The method is not `POST`. |
| `invalid_client` | 401 | The `client_id` is malformed: not an HTTPS URL with a path, and not a known first-party client. This endpoint checks the shape only, so a well-formed but unregistered URL goes on to the grant lookup and answers as `invalid_grant` below. |
| `invalid_grant` | 400 | The code is unknown, expired, already used, or was issued to another client, `redirect_uri`, or PKCE verifier. |
| `invalid_scope` | 400 | A requested `scope` is not one you may hold, or more than 8 scopes. |
| `invalid_target` | 400 | `resource` does not belong to a requested scope. |
| `unsupported_grant_type` | 400 | The `grant_type` is not offered to your client. |
| `server_error` | 500 | A failure no retry fixes, such as a misconfigured signer or identity store. |
| `temporarily_unavailable` | 503 | A dependency failed. Retry after `Retry-After`, but read the warning below before you retry a grant. |

The authorization code is strictly single use for third-party clients. Redeeming it twice, even
with the same verifier after a lost response, revokes the whole grant family: the refresh token stops
working immediately with `invalid_grant`, while existing access tokens are not recalled. They stop
working as services observe the revocation, and they expire within 10 minutes anyway. Do not retry a
code exchange; when you never received the response, send the user through authorization again.

Because the identity store commits before the response is signed, a signer failure after that commit
has already consumed the authorization code or rotated the refresh token. UTS answers
`400 invalid_grant` for such post-commit signing failures so your app knows to re-authorize rather
than replay the spent credential. An ambiguous `503` (for example a database disconnect during
`COMMIT`) or a response lost over the network still does not make a retry safe, because the store
may have already committed the consumption or rotation. Do not retry `authorization_code` or
`refresh_token` on `503` or after a lost response: re-authorize the user instead. (An explicit
`429 temporarily_unavailable` with `Retry-After` on `/token` means the refresh token rotated within
the last 30 seconds and was left unrotated; waiting and retrying with that same current token is
safe.)

## 5. Call the AI Gateway

| Item | Value |
|---|---|
| Base URL | `https://ai-gateway.kilo.ai` |
| Header | `Authorization: Bearer <access_token>` |
| Token lifetime | 600 seconds from issue |

Supported inference endpoints:

| Path | Use |
|---|---|
| `/api/v1/chat/completions` | OpenAI-compatible chat completions |
| `/api/v1/responses` | OpenAI-compatible responses |
| `/api/v1/messages` | Anthropic-compatible messages |
| `/api/v1/embeddings` | Embeddings |
| `/api/v1/audio/transcriptions` | Audio transcription |
| `/api/v1/fim/completions` | Fill-in-the-middle completions |
| `/api/v1/systemone` | System One decisions |

Each path is its own protected resource. Use `GET /api/v1/models` with the same token to list the
models and model IDs your account can use.

```bash
curl -sS https://ai-gateway.kilo.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Hello"}]}'
```

### Read connected account, organization, and balance

If you also requested `kilo-gateway:profile.read`, call `GET /api/v1/profile` with the
`kilo-gateway:profile.read` access token from `issued_tokens`:

```bash
curl -sS https://ai-gateway.kilo.ai/api/v1/profile \
  -H "Authorization: Bearer $PROFILE_ACCESS_TOKEN"
```

Response (`200`, `Cache-Control: private, no-store`):

```json
{
  "account": {
    "id": "3f6f1f8e-...",
    "name": "Ada Lovelace",
    "email": "ada@example.com"
  },
  "organization": {
    "id": "11111111-...",
    "name": "Acme Corp"
  },
  "balance": {
    "credits": 14.25,
    "isDepleted": false
  }
}
```

For a personal consent, `organization` is `null` and `balance` is the current read-only personal
ledger balance. For an organization consent, `organization` names only the consented organization
(other memberships are never listed) and `balance` is the current read-only organization balance
(respecting any member spending allowance). Because this endpoint is strictly read-only, any credit
lots due to expire since the last billing check settle on the next inference or billing operation.

### Organization binding

The organization the user approved on the consent screen is bound in the token's `org` claim. The
gateway bills that organization; a personal approval binds none.

Send no `X-KiloCode-OrganizationId` header, or send exactly the bound organization ID. The header is
case-insensitive.

| Situation | Result |
|---|---|
| No header | The token's own binding is used. |
| Header equals the bound organization | Accepted. |
| Header names another organization, or any organization on a personal token | `403 org_mismatch`. |
| Header names the bound organization, but the user is no longer an effective member | `403 org_mismatch`. |

The gateway re-reads the user's membership and the organization's SSO policy on every request, so a
token that was valid at issue can stop working later.

A token that binds an organization under an SSO-required policy must have been minted from an SSO
sign-in; otherwise the gateway answers `403` with `{"success":false,"error":"access_denied"}`. There
is nothing to configure: the user's sign-in method decides it, and the consent screen already
required a fresh sign-in.

### Gateway responses

The gateway has no single error envelope, so branch on the HTTP status, then read `error_type` and,
where it is present, `error.code`. One literal string is not enough. The bodies you meet are:

- `{"success":false,"error":"<text>"}` for a refused bearer, or an unavailable account check.
- `{"error":"<text>","error_type":"<type>"}` for a rate limit or a temporarily unavailable service.
- `{"error":{"code":"<code>","message":"<text>"},"error_type":"<type>"}` for a missing or rejected
  credential.
- `{"message":"<text>","error_type":"<type>"}` on `/api/v1/systemone` errors.

| Status | Body | Meaning |
|---|---|---|
| `401` | `{"error":{"code":"PAID_MODEL_AUTH_REQUIRED",...},"error_type":"paid_model_auth_required"}` | No `Authorization` header on a model that needs a signed-in caller. |
| `401` | `{"success":false,"error":"invalid_token"}`, with `WWW-Authenticate: Bearer error="invalid_token"`, or `{"error":{"code":"INVALID_TOKEN",...},"error_type":"authentication_required"}` | The token you sent is malformed, expired or revoked. Refresh and retry. |
| `403` | `{"success":false,"error":"org_mismatch"}` | The organization header or the token's binding does not match. |
| `403` | `{"success":false,"error":"access_denied"}`, or `{"success":false,"error":"Access denied (R1)"}` and its `R0` form | SSO is required, or the account or its domain is blocked. The blocked cases put a message in `error`, so branch on the status. |
| `429` | `{"error":"Rate limit exceeded","error_type":"rate_limit_exceeded",...}`, or a promotion-limit envelope with `error.code` | Honor `x-should-retry`: back off and retry standard rate limits, and do not retry when `x-should-retry: false` (such as a free-model promotion limit). |
| `503` | `{"success":false,"error":"temporarily_unavailable"}` with `Retry-After`; `{"error":"Service Unavailable","error_type":"temporarily_unavailable"}` (no `Retry-After`); or `{"message":"...","error_type":"..."}` on `/api/v1/systemone` | The account or policy check is unavailable, or the upstream service is. Honor `Retry-After` when present; otherwise back off on your own schedule. |

Public free models can admit a request that sends no `Authorization` header at all, so a `401` for a
missing credential only appears on models that need a signed-in caller.

A `401` for a supported endpoint, requested with no query string and no `Authorization` header,
carries the `WWW-Authenticate` challenge that names the endpoint's metadata document. An expired
token does not: refresh and retry.

## 6. Refresh tokens

```text
POST https://uts.kiloapps.io/token
Content-Type: application/x-www-form-urlencoded
```

| Form field | Required | Value |
|---|---|---|
| `grant_type` | Yes | `refresh_token` |
| `client_id` | Yes | Your Client ID Metadata Document URL. |
| `refresh_token` | Yes | The current refresh token. |
| `scope` | No | A subset of the granted scopes. It can narrow a grant, never widen it. |
| `resource` | No | A resource indicator that belongs to the requested scope. |

```bash
curl -sS https://uts.kiloapps.io/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "client_id=https://app.example.com/oauth/client.json" \
  --data-urlencode "refresh_token=$REFRESH_TOKEN"
```

The response is the same shape as a code exchange, with a new access token and a new refresh token.

### Rules your backend must implement

These are the failure modes that cost a user their connection. All of them follow from the rotation
model, not from a bug.

1. **Refresh tokens rotate on every refresh.** Each successful refresh replaces the refresh token.
   The old value is retired when the response is produced, not when you receive it.
2. **Reuse revokes the whole family.** Presenting a retired refresh token, including a retry of a
   refresh whose response you lost, revokes every token in the grant family. The user must
   re-authorize. A `503` is no exception: it can arrive after the rotation committed, so a retry of
   that same refresh token is reuse and revokes the family. Do not retry a refresh request on a
   `503` or lost response, and do not race two refreshes with the same token. The one safe retry is
   an explicit `429 temporarily_unavailable` with `Retry-After` from the 30-second rotation
   cooldown, which leaves the current refresh token valid and unrotated.
3. **Serialize refreshes per user.** Hold a lock or mutex keyed by the connected account while a
   refresh runs, and have other requests wait for the result instead of starting their own refresh.
   Two concurrent refreshes with the same token guarantee a revoked family.
4. **Persist the new refresh token atomically, before you use the new access token.** Write the
   rotated value in one transaction. If the process dies between the response and the write, the
   connection is gone and the user must reconnect, so treat the write as the commit point.
5. **Refresh early enough.** An access token lives 600 seconds. Refresh on a timer or on the first
   `401`, never both at once without the lock.

### Lifetimes

| Credential | Lifetime |
|---|---|
| Authorization code | 60 seconds, single use |
| Access token | 600 seconds |
| Refresh token, idle | 30 days, renewed by each rotation |
| Grant family, hard maximum | 90 days from the first authorization |

The 90-day maximum is absolute: after it, the refresh token stops working even if it was rotated
yesterday. Plan for a reconnect roughly once a quarter.

Revoking consent at <https://uts.kiloapps.io/signin/apps> also ends the grant, as does removal of the
user's account.

Losing an organization membership is different. Every refresh of an organization-bound grant re-reads
the live authority and answers `400 invalid_grant` when the user is no longer a member, or when the
organization's live SSO proof no longer matches the grant. The family row is not revoked. If
membership comes back before the idle expiry and the policy admits the token again, a later refresh
works with the same refresh token. Treat the `invalid_grant` as a reconnect for your app, and do not
read it as a consent withdrawal.

### Handling `invalid_grant`

A refresh answers `400 invalid_grant` when:

- the refresh token is unknown, orphaned from a revoked family, or past its idle expiry or the
  family's 90-day limit;
- the token was issued to another `client_id`;
- the user withdrew consent;
- the account is no longer active, or the bound organization's policy no longer admits the token
  (membership loss or a changed SSO proof, which leaves the family active);
- the token was already rotated, in which case the family is revoked.

Treat every `invalid_grant` the same way: stop refreshing, delete the stored tokens, and ask the user
to reconnect. Do not retry.

## 7. Disconnect and revoke

Revoke with the refresh token:

```text
POST https://uts.kiloapps.io/revoke
Content-Type: application/x-www-form-urlencoded
```

| Form field | Required | Value |
|---|---|---|
| `client_id` | Yes | Your Client ID Metadata Document URL. |
| `token` | Yes | The refresh token to revoke. |

```bash
curl -sS -X POST https://uts.kiloapps.io/revoke \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "client_id=https://app.example.com/oauth/client.json" \
  --data-urlencode "token=$REFRESH_TOKEN"
```

Revoking a refresh token ends the whole grant family: no further refresh works, and the revocation is
published to Kilo's services so that issued access tokens stop working as each service observes it. A
successful call answers `200` with an empty body. An unknown or already revoked token also answers
`200`, so the call is safe to repeat.

`/revoke` checks only the shape of `client_id` (an HTTPS URL with a path) and never fetches your
document, so a well-formed but unregistered URL also answers `200`. A token that belongs to another
client changes nothing and answers `200` as well. Do not read `200` as proof that the client ID or
the token existed.

Passing the JWT access token instead of the refresh token answers `400 unsupported_token_type`. Always
revoke the refresh token; the access token is not a revocation handle.

| Error | Status | Cause |
|---|---|---|
| `invalid_request` | 400 | Missing `token` or `client_id`, or a body that is not form-encoded. |
| `invalid_client` | 401 | The `client_id` is not an HTTPS URL with a path, and is not a known first-party client. |
| `unsupported_token_type` | 400 | `token` looks like a JWT access token. Send the refresh token. |
| `temporarily_unavailable` | 503 | Revocation was recorded but not yet published everywhere. Retry; the retry finds it revoked. |

`POST /revoke` ends the token grant family, but leaves the remembered consent row active (so
reconnecting the same client, organization, and scopes does not prompt again). Users can review and
withdraw consent itself at <https://uts.kiloapps.io/signin/apps>, which lists every app, its scopes,
and its organization, and ends every live grant family for that consent.

### Optional: check a refresh token

```text
POST https://uts.kiloapps.io/introspect
Content-Type: application/x-www-form-urlencoded
```

Send `client_id` and `token` (the refresh token). An active token answers `200`:

```json
{
  "active": true,
  "token_type": "refresh_token",
  "client_id": "https://app.example.com/oauth/client.json",
  "sub": "3f6f1f8e-...",
  "scope": "kilo-gateway:inference",
  "iat": 1765000000,
  "exp": 1767592000,
  "iss": "https://uts.kiloapps.io",
  "sid": "9b2f6c1e-..."
}
```

An unknown, revoked or expired token, and any access token, answers `{"active":false}`. Run one check
when you need to drop a dead connection, for example during a migration or a health check.

### Revocation timing

Revocation takes effect in Kilo's authorization service immediately, and the AI Gateway checks the
revocation state as it verifies each token. An access token that was already issued can keep working
until it expires (at most 10 minutes) if the revocation has not reached the verifying service yet. Do
not rely on revocation as an instant kill switch for an in-flight request.

## 8. Device code flow for CLI and headless apps

Apps that cannot open a browser can use the RFC 8628 device grant. It needs no `redirect_uri`, and it
creates the same kind of grant family, so refresh, revoke and the consent page work the same way.

Declare the grant in your metadata document:

```json
{
  "client_id": "https://app.example.com/oauth/client.json",
  "client_name": "Example CLI",
  "grant_types": ["urn:ietf:params:oauth:grant-type:device_code"],
  "token_endpoint_auth_method": "none"
}
```

When the document declares only the device-code URN, `redirect_uris` is not required. To support both
flows, declare both grants and include your `redirect_uris`.

### Request a device code

```text
POST https://uts.kiloapps.io/device_authorization
Content-Type: application/x-www-form-urlencoded
```

| Form field | Required | Value |
|---|---|---|
| `client_id` | Yes | Your Client ID Metadata Document URL. |
| `scope` | Yes | `kilo-gateway:inference` |

```bash
curl -sS https://uts.kiloapps.io/device_authorization \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "client_id=https://app.example.com/oauth/client.json" \
  --data-urlencode "scope=kilo-gateway:inference"
```

Response:

```json
{
  "device_code": "t3X...",
  "user_code": "BCDF-GHJK",
  "verification_uri": "https://uts.kiloapps.io/device",
  "verification_uri_complete": "https://uts.kiloapps.io/device#user_code=BCDF-GHJK",
  "expires_in": 600,
  "interval": 5
}
```

Show `user_code` and `verification_uri` to the user. `verification_uri_complete` carries the code in
the URL fragment, which never leaves the browser; offer it as a clickable link when you can open a
browser.

The user code is 8 characters from an unambiguous alphabet, shown as `XXXX-XXXX`. The device code
lives 10 minutes.

### Poll for the token

```text
POST https://uts.kiloapps.io/token
Content-Type: application/x-www-form-urlencoded
```

| Form field | Required | Value |
|---|---|---|
| `grant_type` | Yes | `urn:ietf:params:oauth:grant-type:device_code` |
| `device_code` | Yes | The `device_code` from the previous response. |
| `client_id` | Yes | Your Client ID Metadata Document URL. |

Poll no faster than `interval` seconds until you get a token or an error. A successful poll returns
the same token response as the authorization code flow.

| Error | Status | Meaning |
|---|---|---|
| `authorization_pending` | 400 | The user has not approved yet. Keep polling at the same interval. |
| `slow_down` | 400 | Poll less often. Add 5 seconds to your interval and continue. |
| `access_denied` | 400 | The user denied the request. Stop. |
| `expired_token` | 400 | The device code expired. Start a new device authorization. |
| `invalid_grant` | 400 | The code is unknown or was already redeemed, or the user approved it and the tokens could not be issued. Start a new device authorization. |

The device code is single use. Redeeming it twice revokes the grant family, exactly like a replayed
authorization code. That includes the case where the first redemption consumed the code and the
tokens could not be issued: the poll then answers `400 invalid_grant` with a description saying the
sign-in must start again, but the code is already spent, so retrying it is reuse and revokes the
family. Start a new device authorization instead, and never retry a poll whose response you lost.

`/device_authorization` can itself answer `429 slow_down` with `Retry-After` when one address has too
many pending device codes. Wait and try again.

The approval happens at `https://uts.kiloapps.io/device`. The user signs in to Kilo, sees your app
name, metadata URL and requested access, and the page decides from that sign-in:

- A code the user typed is approved when the browser sign-in is less than 10 minutes old, or after a
  passkey step-up.
- A code that arrived through `verification_uri_complete` always needs the passkey step-up, even
  right after a fresh sign-in. The page says so and offers "Type the code from your device" instead.
- A session that already passed a passkey step-up in the last 10 minutes approves either kind.

So an account without a passkey cannot approve a link. Offer `verification_uri` and `user_code`
prominently, keep the link optional, and the user types the code at `https://uts.kiloapps.io/device`,
signing in again first if that sign-in is more than 10 minutes old. The page warns the user to
continue only if they started the sign-in themselves. Approval records a consent that the user can
withdraw at `https://uts.kiloapps.io/signin/apps`.

## 9. Current limitations and non-goals

- **Not an OpenID Connect provider.** There is no `/.well-known/openid-configuration`, no `id_token`,
  no `/userinfo`, and no `openid`, `email` or `profile` scope. The access token's `sub` is an opaque
  Kilo account UUID and `org` is an organization UUID; neither is an email address or a display name.
  If you need a human-readable identity, ask the user for it inside your app.
- **Public clients only.** No Dynamic Client Registration: `/register` does not exist. There is no
  developer portal, no confidential client, no `client_secret` and no `client_credentials` grant.
- **Two third-party AI Gateway scopes.** `kilo-gateway:inference` and `kilo-gateway:profile.read`
  are the AI Gateway scopes a third-party client can hold. Other gateway and account scopes belong
  to Kilo's own clients; requesting one answers `invalid_scope`.
- **No DPoP for third-party clients.** Public discovery omits `dpop_signing_alg_values_supported` so
  standard OAuth 2.1 SDKs do not enable DPoP automatically. A third-party authorization or token
  request that carries `dpop_jkt` or a `DPoP` header is refused with `invalid_request`.
- **No implicit or hybrid flow.** `response_type` must be `code`, and PKCE `S256` is mandatory.
- **A consent is a grant.** Withdrawing consent at `/signin/apps` ends the grant family: refresh
  calls start answering `invalid_grant`, and issued access tokens stop working as the revocation
  reaches Kilo's services.
