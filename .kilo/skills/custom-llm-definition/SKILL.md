---
name: custom-llm-definition
description: Writes and verifies custom LLM definition JSON for the admin Custom LLMs page, for private, public, or partner models served directly by an upstream provider. Use when asked for a custom LLM definition, adding or making public a model served by an upstream provider, adding a partner provider for a catalog model, or choosing reasoning settings for an OpenAI-compatible upstream.
---

# Custom LLM definitions

A custom LLM is a `custom_llm2` row: a `public_id`, a `definition` JSON, and encrypted
credentials. Admins create it on `/admin/custom-llms` (`apps/web/src/app/admin/custom-llms/`),
backed by `apps/web/src/routers/admin/custom-llm-router.ts`. Deliver the definition JSON and the
credentials shape; do not write rows yourself.

User-facing UI calls these models **Promotional models** (see `CONTEXT.md`); "custom LLM" stays
correct in platform admin UI and code.

## Sources of truth

| Need | Location |
|---|---|
| Definition, credentials, public-id rules | `CustomLlmDefinitionSchema`, `CustomLlmCredentialsSchema`, `CustomLlmPublicIdSchema` in `packages/db/src/schema-types.ts` |
| Public-id claim checks | `assertPublicIdIsClaimable` in `apps/web/src/routers/admin/custom-llm-router.ts` |
| Request body rewriting; URL, auth, and signing | `providers/build-direct-provider.ts`; `providers/upstream-request.ts` (under `packages/web-shared/src/lib/ai-gateway/`) |
| Reasoning request and response transforms | `providers/reasoning-effort.ts`; `applyReasoningDetailsTransform` in `providers/apply-provider-specific-logic.ts`; `replaceReasoningObjectWithReasoningEffort` in `providers/request-helpers.ts`; `applyReasoningDetailsResponseTransform` in `reasoning-details-transform.ts` |
| Variants that clients receive | `packages/app-shared/src/model-variants.ts` |
| Secure proxy | `apps/ai-gateway-secure-proxy/AGENTS.md`; `providers/secure-proxy-sender.ts` |

Read the schema before writing JSON; fields change. The rules below are the behavior the schema
does not show.

## Workflow

1. **Collect upstream metadata.** Query the provider's OpenAI-compatible `/models` endpoint for
   the exact model id, context size, max output tokens, input modalities, and supported endpoints.
   For gaps, use OpenRouter metadata for the model or its previous release:
   `https://openrouter.ai/api/v1/models` and `/api/v1/models/<author>/<slug>/endpoints`. Prefer
   the same provider's OpenRouter endpoint over the model-level `top_provider`.
2. **Probe the upstream directly** with credentials from the environment (see
   [Credentials](#credentials)), or the key the user supplies.
   - A plain non-streaming request: find where reasoning appears (see the transform table).
   - A streamed request with `tools` and `stream_options.include_usage`.
   - A follow-up turn whose assistant message carries the earlier reasoning field and a
     `tool_calls` entry, followed by a `tool` result. The upstream must accept it.
   - Reasoning controls: `reasoning_effort: "none"`, each effort level, and OpenRouter's
     `reasoning: {enabled: false}`, comparing whether reasoning output appears and whether
     completion tokens change. Upstreams may reject individual levels.
   - Image input with a base64 data URL, and a repeated long prompt to check `cached_tokens`.
   - If the upstream rejects unknown fields (for example Mistral's 422 `extra_forbidden`), send
     each field the gateway or clients may add, one at a time, and list the rejected ones in
     `remove_from_body`.
3. **Write the definition** using the rules below, then validate it the way the admin UI does
   (`apps/web/src/app/admin/custom-llms/CustomLlmsContent.tsx`): parse it with
   `deepStrict(CustomLlmDefinitionSchema)` from `apps/web/src/lib/zod/deep-strict.ts`, which
   rejects unknown keys at every level, and then with `CustomLlmDefinitionSchema` for the
   cross-field rules. Run it as a `tsx` script under `apps/web/src` (in a fresh worktree, install
   dependencies first; see the `repository-verification` skill). Unknown keys matter: the server
   silently drops them, and the admin UI rejects them.
4. **Report** what was tested and any upstream gaps such as missing cached-token usage.

## Credentials

Never print, log, or write secret values to files or chat output, and print only non-secret
results. Keep secrets out of command-line arguments too, where other local processes can read
them: pass them to curl on stdin (`-H @-` or `-K -`) from the shell builtin `printf`, and read
them in `jq` with `env.NAME` instead of `--arg`. If a needed variable is not set, ask the user for
the key instead of guessing or searching for it.

| Environment variable | Credentials type |
|---|---|
| `<PROVIDER>_API_KEY`, for example `NOVITA_API_KEY` | `api_key` or `x-api-key` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `aws_bedrock` |
| `GOOGLE_APPLICATION_CREDENTIALS` (path to a service account key JSON file) | `service_account` |

### API keys

```sh
printf 'Authorization: Bearer %s\n' "$NOVITA_API_KEY" |
  curl -s https://api.novita.ai/openai/v1/models -H @-
```

### AWS Bedrock

Pick a region where the model is available, and use the same region in the credentials. curl signs
with SigV4; the service is `bedrock-mantle` for `bedrock-mantle.*` hosts and `bedrock` otherwise,
matching `getBedrockSigningService`.

```sh
printf 'user = "%s:%s"\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" |
  curl -s -K - --aws-sigv4 "aws:amz:us-east-1:bedrock-mantle" \
  https://bedrock-mantle.us-east-1.api.aws/v1/models
```

### Google Vertex AI

Exchange the service account key for an access token through Application Default Credentials.
This does not change the active `gcloud` account. Shell variables may not persist across tool
calls, so run the Vertex probes in the same command or script as the token exchange.

```sh
tok=$(gcloud auth application-default print-access-token)
proj=$(jq -r .project_id "$GOOGLE_APPLICATION_CREDENTIALS")
printf 'Authorization: Bearer %s\n' "$tok" |
  curl -s "https://aiplatform.googleapis.com/v1/projects/$proj/locations/global/endpoints/openapi/chat/completions" \
  -H @- -H 'Content-Type: application/json' -d '{"model":"google/gemini-2.5-flash","messages":[{"role":"user","content":"Say hi"}]}'
```

### Secure proxy

`secure_proxy` credentials route requests through `apps/ai-gateway-secure-proxy` (`sfo1` only).
The gateway authenticates to the proxy with an STS service token that only the `ai-gateway`
workload can hold, so the proxy cannot be probed by hand. Probe the upstream directly instead.
The proxy removes `kilo_secure_proxy: { url, headers }` from the body and POSTs the rest to `url`
with those headers and `Content-Type: application/json`. The gateway builds `headers` as for a
direct upstream: its attribution headers, the credentials' `config.extra_headers` in place of the
auth header, and the definition's `extra_headers`. The proxy does not follow upstream redirects;
they become 502 errors.

## Definition rules

- **`internal_id`** is the upstream model id, and almost every upstream needs it. The gateway sets
  the upstream `model` to `internal_id`, or deletes `model` when it is unset, after merging
  `extra_body`, so `extra_body.model` never reaches the upstream. Leave it unset only for the rare
  upstream that takes the model from the URL and does not need `model` in the body; then put the
  full endpoint URL in `base_url` with `disable_url_suffix`.
- **`base_url`** is the API root, without a trailing slash; the gateway appends
  `/chat/completions`, `/responses`, `/messages` or a Gemini model path. It does not normalize slashes. Set
  `disable_url_suffix` only when `base_url` is the full endpoint URL. Production requires HTTPS
  to a public host. With `secure_proxy` credentials, these rules apply to `config.url` instead,
  which the credentials schema requires to be HTTPS even in local development.
- **`generate_content`** requires `internal_id` and forbids `disable_url_suffix`.
  The model and streaming method go in the path, not the upstream JSON body.
- **`remove_from_body`** takes dotted paths where `*` matches every array element or object value,
  for example `messages.*.content.*.cache_control`. **`extra_body`** is shallowly merged after it.
  Neither can express a per-request choice such as a reasoning toggle.
- **Paid server features:** Free custom LLMs strip client-supplied paid plugins, server tools
  (including Gemini built-ins), and `web_search_options` before applying the definition's
  `extra_body`. Non-free models forward these fields by default. The upstream can bill the
  configured account for enabled features, and token counts alone do not itemize tool charges.
  To block plugins and web search options on a non-free model, for example, use
  `"remove_from_body": ["plugins", "web_search_options"]`. Removing `tools` also removes client
  function declarations; if disabling all tools, remove `tool_choice` or `toolConfig` as applicable.
- **`extra_headers`** are set after the auth header, so they can override it.
- **OpenRouter's `provider` routing object reaches the upstream.** Clients send it, an
  organization's data collection policy adds to it, and for public models organization provider
  policy and the `inference_providers` intersection also set it. The custom provider forwards it
  as-is, so organization requests can fail where anonymous ones pass. Unless the upstream is
  OpenRouter-compatible, set `"remove_from_body": ["provider"]`, and include a `provider` object
  such as `{"only": ["<slug>"]}` in the upstream probe.
- **`opencode_settings.ai_sdk_provider`** selects the client API: `anthropic` uses Messages,
  `openai` uses Responses, and `openrouter` or unset uses Chat Completions. The gateway does not
  translate between APIs. `api_kinds`, when set, must include that API.
- **`supports_image_input`** follows the upstream's input modalities, not the model family.
- **`pricing`** is what Kilo bills users in USD per million tokens; leave it unset for free ids.
  Start with `[{"start_context_length":0,"input":1,"output":4,"cache_read":0.1}]`.
  Each tier applies to the entire request when its input count reaches `start_context_length`;
  list the tiers in strictly increasing order. `cache_read` and `cache_write` default to `input`;
  `reasoning` defaults to `output`. Set an explicit `0` for a free token category. Each tier can
  have `time_adjustments`, for example `[{"days":[1,2,3,4,5],"start":"08:00","end":"12:00","multiplier":2}]`.
  The first matching UTC window at request start applies (Sunday = 0, end exclusive). A window
  can specify replacement `pricing` rates instead of a `multiplier`.
  `may_train_on_prompts: false` (requires `pricing`) admits `data_collection: deny` requests; no
  custom LLM ever qualifies for `zdr`.

### Reasoning response transform

| Upstream reasoning field | `reasoning_details_transform` |
|---|---|
| `reasoning_details` (OpenRouter-shaped) | omit |
| `reasoning_content` string (DeepSeek style) | `reasoning-content` |
| `reasoning` string | `reasoning` |
| Gemini thought signatures | `gemini-thought` |
| Mistral `thinking` content chunks | `mistral-thinking` |

On Chat Completions requests with `reasoning-content` or `reasoning`, the gateway converts client
`reasoning_details` back into that string and replaces OpenRouter's `reasoning` object with
`reasoning_effort`. A `reasoning` object without an effort, such as `{ "enabled": false }`, is
dropped, not translated, so only an effort of `none` (in `reasoning` or `reasoning_effort`) or an
upstream-native field that passes through can turn reasoning off for these upstreams.

After [client alias resolution](../../../packages/web-shared/AGENTS.md#ai-gateway-request-compatibility),
`extra_body` replaces top-level fields;
setting one spelling does not clear the other. The selected transform then determines which
effort reaches the upstream:

- `reasoning-content`, `reasoning`, and `gemini-thought` prefer `reasoning_effort`. To set a
  nested effort without a client alias taking priority, use
  `{"remove_from_body":["reasoning_effort"],"extra_body":{"reasoning":{"effort":"medium"}}}`.
- `mistral-thinking` prefers `reasoning.effort`. To force a flat `none` even when the client
  requests a nested effort, use
  `{"remove_from_body":["reasoning.effort"],"extra_body":{"reasoning_effort":"none"}}`.

### Reasoning options

Both fields live under `opencode_settings`. The catalog serves explicit `variants` as they are and
otherwise derives the legacy OpenRouter-shaped list from `reasoning_options`
(`providers/legacy-variants.ts`) for Kilo CLI v1 clients before v7.8.30. Kilo CLI since v7.8.30,
the Kilo v2 runtime and this repository's pickers derive variants from `reasoning_options` and use
`variants` only without them, so set only one of the two. `@kilocode/app-shared/model-variants`
owns that v2 derivation: a `toggle` yields `none` and `thinking`, but yields no variants on the
`openai` protocol, which takes only effort values, or for always-on Claude (Fable, Mythos), which
also drops `none` from an effort list. An effort list yields one variant per accepted effort, and
`[]` (always on) yields no variants.

- Upstream honors `reasoning_effort: "none"` and ignores other effort levels: use
  `[{ "type": "toggle" }]`.
- Upstream honors distinct effort levels: use an `effort` option with the accepted values.
- Upstream cannot disable reasoning: use `[]` (always on).
- Upstream rejects an effort clients send: map it to an accepted one with the top-level
  `reasoning_effort_map`, for example `{ "xhigh": "high" }`. The gateway rewrites recognized
  effort values in each API's effort fields before
  `remove_from_body` and `extra_body` apply.
- With neither `reasoning_options` nor `variants`, clients get no variants. Start from the options
  that OpenRouter or models.dev list for the model and adjust to the probe results.

## Access

- **Private:** omit `public` and grant access with `organization_ids` and/or `group_ids`. Requests
  must carry one of those organizations; anonymous and personal callers are refused. With neither
  field, nobody can reach the row.
- **Public:** add `public: { inference_providers, description }` and remove `organization_ids`
  and `group_ids`; the schema rejects both together. Kilo pays the upstream.
  A public model is free when its `public_id` is a
  free model id (`isFreeModel`, for example one listed in the custom pricing config's
  `free_models`); then `pricing` must be unset. Otherwise `pricing` bills callers.
  Anonymous access requires a free ID and neither `public.require_authentication` nor
  `public.require_data_consent`. Consent requires acceptance of the model's data terms. Use
  the OpenRouter provider slug in `inference_providers` when one exists; an unknown slug becomes
  a synthesized provider. Organization model and provider allow lists apply to public models.
- **Provider slugs** in `inference_providers` and `inference_provider` must not name a BYOK-only
  provider such as `synthetic` (`getDirectByokProviderListings`); the admin page rejects them.
- **`country_deny_list`** (uppercase ISO alpha-2 codes) hides the model from and refuses it to
  requests from those countries.
- **Partner:** `partner: { inference_provider }` plus `pricing`, without `public`,
  `organization_ids`, `group_ids`, or `country_deny_list`. The `public_id` is the existing
  OpenRouter catalog id it serves, which the admin page requires. When some provider already
  lists the model, the provider sync also lists it under `inference_provider`, so use the OpenRouter provider slug when one exists; an unknown
  slug becomes a synthesized provider. Kilo-paid requests try an
  eligible partner first (`resolvePartnerRoute` in `providers/get-provider.ts` lists the skip
  reasons) and fall back to the regular route on an unsuccessful status, unless the client went
  away or the time budget is spent, so an upstream rejection shows up only as a fallback in the
  logs. Clients see the catalog's metadata and variants, not the definition's. Map efforts the
  upstream rejects with `reasoning_effort_map`, or declare the supported ones in
  `opencode_settings.reasoning_options` so requests for other efforts skip the partner.
  An empty list does not restrict partner eligibility. Keep
  `pricing` at or below the catalog price, including OpenRouter's off-peak rates. Set
  `is_enabled: false` to turn the partner off and keep the row.

## Naming and descriptions

- `public_id`: for non-partner rows, the upstream id when it is free of OpenRouter collisions.
  It must be lowercase, must not contain `:` or `~`, use a Kilo prefix (`kilo/`, `kilo-auto/`,
  `kilocode/`), or differ only in case from an existing row (`CustomLlmPublicIdSchema`). A
  non-partner id also must not exist in the OpenRouter model list or use a direct BYOK or
  `private-` prefix (`assertPublicIdIsClaimable`); a partner id must exist in that list. Gateway model-specific rules match substrings of
  `public_id` (for example `claude`, `gemini`, `qwen`), not `internal_id`.
- `display_name`: OpenRouter style, `Author: Model Name`, with ` (free)` appended for public
  free models.
- `public.description`: what the model is, plus any sponsorship and its end date with the year,
  for example "provided free of charge by <Provider> until <Month D, YYYY>".

## Credentials and updates

- Bearer key: `{ "type": "api_key", "api_key": "<key>" }`; `x-api-key` header:
  `{ "type": "x-api-key", "api_key": "<key>" }`.
- AWS Bedrock IAM keys: `{ "type": "aws_bedrock", "region": "<region>", "access_key_id": "<id>",
  "secret_access_key": "<secret>" }`. A Bedrock API key uses `api_key` instead.
- Google service account: the key JSON itself, unchanged (`"type": "service_account"`).
- Secure proxy: `{ "type": "secure_proxy", "config": { "url": "<upstream API root>",
  "extra_headers": { "Authorization": "Bearer <key>" } } }`, with the definition's `base_url` set
  to the proxy's `/api/proxy` URL. That URL's origin must equal the gateway's
  `SECURE_PROXY_EXPECTED_ORIGIN` (see `ENVIRONMENT.md`), or every request is refused before it is
  sent.
- When the admin needs the filled-in JSON, build it from the environment with `jq` and pipe it to
  the clipboard (`pbcopy` on macOS, `wl-copy` or `xclip -selection clipboard` on Linux), never
  to tool output or a file, for example
  `jq -n '{type: "api_key", api_key: env.NOVITA_API_KEY}' | pbcopy`, or
  `jq . "$GOOGLE_APPLICATION_CREDENTIALS" | pbcopy` for a service account. Without a clipboard
  tool, give the admin the command to run themselves.
- Supply credentials on creation or when changing the `base_url` origin. An update can
  retain stored credentials only when the existing origin is known and unchanged.
- The public-id checks run when no row with that exact id exists, when a row switches between
  partner and non-partner, and on every copy. Partners cannot be copied. A copy drops
  `internal_id` unless supplied; always supply it for `generate_content`.
