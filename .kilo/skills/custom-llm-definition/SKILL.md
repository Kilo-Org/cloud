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
| Reasoning request and response transforms | `applyReasoningDetailsTransform` and `replaceReasoningObjectWithReasoningEffort` in `providers/apply-provider-specific-logic.ts`; `custom-llm/reasoning-effort-map.ts` |
| Variants that clients receive | `providers/legacy-variants.ts`; per-family options in `providers/reasoning-options.ts` |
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
3. **Write the definition** using the rules below, then validate it with
   `CustomLlmDefinitionSchema.strict().safeParse` in a `tsx` script under `packages/db/src`
   (in a fresh worktree, install dependencies first; see the `repository-verification` skill).
   Unknown keys matter: the server silently drops them, and the admin UI rejects them.
4. **Report** what was tested and any upstream gaps such as missing cached-token usage.

## Credentials

Never print, log, or write secret values to files or chat output. Reference them as shell
variables (`"$NOVITA_API_KEY"`) and print only non-secret results. If a needed variable is not
set, ask the user for the key instead of guessing or searching for it.

| Environment variable | Credentials type |
|---|---|
| `<PROVIDER>_API_KEY`, for example `NOVITA_API_KEY` | `api_key` or `x-api-key` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `aws_bedrock` |
| `GOOGLE_APPLICATION_CREDENTIALS` (path to a service account key JSON file) | `service_account` |

### API keys

```sh
curl -s https://api.novita.ai/openai/v1/models -H "Authorization: Bearer $NOVITA_API_KEY"
```

### AWS Bedrock

Pick a region where the model is available, and use the same region in the credentials. curl signs
with SigV4; the service is `bedrock-mantle` for `bedrock-mantle.*` hosts and `bedrock` otherwise,
matching `getBedrockSigningService`.

```sh
curl -s --aws-sigv4 "aws:amz:us-east-1:bedrock-mantle" \
  --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  https://bedrock-mantle.us-east-1.api.aws/v1/models
```

### Google Vertex AI

Exchange the service account key for an access token through Application Default Credentials.
This does not change the active `gcloud` account. Shell variables may not persist across tool
calls, so run the Vertex probes in the same command or script as the token exchange.

```sh
tok=$(gcloud auth application-default print-access-token)
proj=$(jq -r .project_id "$GOOGLE_APPLICATION_CREDENTIALS")
curl -s "https://aiplatform.googleapis.com/v1/projects/$proj/locations/global/endpoints/openapi/chat/completions" \
  -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -d '{"model":"google/gemini-2.5-flash","messages":[{"role":"user","content":"Say hi"}]}'
```

### Secure proxy

`secure_proxy` credentials route requests through `apps/ai-gateway-secure-proxy` (`sfo1` only).
The gateway authenticates to the proxy with an STS service token that only the `ai-gateway`
workload can hold, so the proxy cannot be probed by hand. Probe the upstream directly instead:
the proxy removes `kilo_secure_proxy: { url, headers }` from the body and POSTs the rest to `url`
with exactly those headers, which are the credentials' `config.extra_headers`. It does not follow
upstream redirects; they become 502 errors.

## Definition rules

- **`internal_id` is required in practice.** The gateway sets the upstream `model` to
  `internal_id`, or deletes `model` when it is unset. It overrides `extra_body.model`.
- **`base_url`** is the API root, without a trailing slash; the gateway appends
  `/chat/completions`, `/responses`, or `/messages` and does not normalize slashes. Set
  `disable_url_suffix` only when `base_url` is the full endpoint URL. Production requires HTTPS
  to a public host. With `secure_proxy` credentials, these rules apply to `config.url` instead.
- **`remove_from_body`** takes dotted paths where `*` matches every array element or object value,
  for example `messages.*.content.*.cache_control`. **`extra_body`** is shallowly merged after it.
  Neither can express a per-request choice such as a reasoning toggle.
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
- **`pricing`** is what Kilo bills users, in custom pricing tiers; leave it unset for free ids.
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
`reasoning_effort`. A `reasoning` object without an effort is dropped, not translated, so only
`reasoning_effort: "none"` can turn reasoning off for these upstreams.

### Reasoning options

Kilo CLI v2 builds variants from `reasoning_options`; v1 receives legacy `variants` derived by
`legacy-variants.ts`. A `toggle` yields `instant` (`effort: none`) and `thinking`
(`effort: high`); an effort list yields one variant per effort. An explicit `variants` field
overrides the derived ones.

- Upstream honors `reasoning_effort: "none"` and ignores other effort levels: use
  `[{ "type": "toggle" }]`.
- Upstream honors distinct effort levels: use an `effort` option with the accepted values.
- Upstream cannot disable reasoning: use `[]` (always on).
- Upstream rejects an effort clients send: map it to an accepted one with
  `reasoning_effort_map`, for example `{ "xhigh": "high" }`. The gateway rewrites the effort in
  the request body before sending it upstream.
- Custom LLMs get no family fallback; with neither `reasoning_options` nor `variants`, clients get
  no variants. Start from the family's options in `reasoning-options.ts` and adjust to the probe
  results.

## Access

- **Private:** omit `public` and grant access with `organization_ids` and/or `group_ids`. Requests
  must carry one of those organizations; anonymous and personal callers are refused. With neither
  field, nobody can reach the row.
- **Public:** add `public: { inference_providers, description }` and remove `organization_ids`
  and `group_ids`; the schema rejects both together. Public custom LLMs are free to every caller,
  including anonymous ones, subject to free-model rate limits, and Kilo pays the upstream. Use
  the OpenRouter provider slug in `inference_providers` when one exists; an unknown slug becomes
  a synthesized provider. Organization model and provider allow lists apply to public models.
- **`country_deny_list`** (uppercase ISO alpha-2 codes) hides the model from and refuses it to
  requests from those countries.
- **Partner:** `partner: { inference_provider }` plus `pricing`, without `public`,
  `organization_ids`, `group_ids`, or `country_deny_list`. The `public_id` is the existing
  OpenRouter catalog id it serves, which the admin page requires. Kilo-paid requests try the
  partner first and fall back to the regular route on any unsuccessful status, so an upstream
  rejection shows up only as a fallback in the logs. Clients see the catalog's metadata and
  variants, not the definition's, so the upstream must accept every effort Kilo offers for that
  family (or map it with `reasoning_effort_map`). Keep `pricing` at or below the catalog price,
  including OpenRouter's off-peak rates, which tiers cannot express. Delete the row to turn the
  partner off.

## Naming and descriptions

- `public_id`: the upstream id when it is free of OpenRouter collisions. It must be lowercase, and
  must not exist in the OpenRouter model list, use a direct BYOK prefix or a Kilo prefix
  (`kilo/`, `kilo-auto/`, `kilocode/`), contain `:` or `~`, match a built-in free model id, or
  differ only in case from an existing row. Gateway model-specific rules match substrings of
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
  `jq -n --arg k "$NOVITA_API_KEY" '{type: "api_key", api_key: $k}' | pbcopy`, or
  `jq . "$GOOGLE_APPLICATION_CREDENTIALS" | pbcopy` for a service account. Without a clipboard
  tool, give the admin the command to run themselves.
- Upserting an existing `public_id` without credentials keeps the stored credentials, so
  converting a private row to public needs only the new definition. Creating a row requires
  credentials.
- The public-id checks run when no row with that exact id exists, and on every copy. A copy drops
  `internal_id` unless one is supplied.
