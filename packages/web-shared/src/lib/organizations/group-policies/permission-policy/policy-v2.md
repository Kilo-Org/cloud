# Organization permission policy v2

This is the contract between Cloud policy authoring and delivery and the Core permission evaluator. Policy schema versions are independent of Core versions. [Portable examples and test vectors](v2-fixtures.json) are part of this contract; they are not runtime policy inputs.

## Authored and stored documents

A named record has an organization, stable ID, name, immutable kind (`agent_permissions` or `client_configuration`), integer `schema_version`, JSON `document`, and edit metadata. Cloud sets `schema_version: 2` on newly written records in the v2 format. Name, kind, IDs, version, and the separate organization-lock setting are metadata, not keys in the authored document. For example, the complete stored policy payload (excluding row identity and edit metadata) for a configuration that disables auto-approval is:

```json
{"kind":"client_configuration","schema_version":2,"document":{"disable_auto_approve":true}}
```

Accept strict JSON: reject duplicate object keys, comments, trailing commas, explicit `null`, and fields not listed for that object. `tools` is the only map with extensible keys. Do not accept wrapped `{type, data}` policies, retired `auto_approve` or `show_session_dollar_values` fields, or legacy per-shell profiles. Patterns are data, not command lines or code to execute, and policies must not contain secrets or member data.

The top level of Agent Permissions is the All OS permission set. All fields in a set are optional. `{}` is a complete, neutral All OS set.

| Field | Shape | Omitted or empty |
|---|---|---|
| `unrestricted_mode` | `"allow"` or `"deny"` | Omitted adds no restriction. `"allow"` cannot override any other prohibition. |
| `tools` | Exact tool-key map. A value is an action or `{rules, fallback?}`. | Omitted, `{}`, or an unmatched rule without a fallback adds no restriction. |
| `shell` | `{allowed_shells, fallback, rules}`, all required. | Omitted adds no shell-specific decision. An empty allowlist denies every shell; empty rules apply the fallback to understood commands. |
| `mcp_tools` | `{fallback, rules}`, both required. | Omitted adds no MCP decision. Empty rules apply the fallback to every MCP call. |
| `custom_tools` | `{fallback, rules}`, both required. | Omitted adds no custom-tool decision. Empty rules apply the fallback to every custom call. |
| `by_os` | Optional map with only `linux`, `macos`, and `windows` keys, each holding a permission set without `by_os`. Authored and stored Agent Permissions only. | Omitted or `{}` selects no OS addition. A present empty set is neutral; it does not replace All OS. |

Actions are exactly `allow`, `ask`, and `deny`. Tool keys are 1 to 128 ASCII characters from `[A-Za-z0-9_.*:-]`, excluding `__proto__`. They name exact permission keys, even when they contain `*`; use an own-key lookup. Unknown keys with valid values can be stored and delivered but do not register a new capability. `tools.bash` accepts only a scalar action. A resource-tool object requires `rules` (possibly empty) and accepts an optional action `fallback`. A tool with no resource to match uses only the fallback if defined.

A basic rule is `{pattern, action}`, both required. `pattern` is a string of 1 to 512 UTF-16 code units with at least one non-whitespace character and no Unicode `Cc` control character. Do not trim or reorder patterns. Use Kilo permission wildcard matching, not the shell's glob or regex syntax: `*` matches any sequence, `?` one character, other characters are literal, and a final ` *` group is optional. Preserve the existing matcher normalization for shell and resource patterns. Category name globs are matched against the complete normalized key, case-sensitively. Within one list the **last matching rule** wins; only then apply its fallback if no rule matched. An empty rule list is valid. Object key order never controls precedence.

Client Configuration accepts the optional boolean fields `disable_auto_approve`, `disable_telemetry`, `hide_session_dollar_values`, and `disable_client_byok`. `{}`, `false`, and omission add no restriction. Resolve the flags independently: any applicable `true` wins. There is no `by_os` for this kind. Do not deliver a false flag or serialize the lock as a Client Configuration flag.

## Shell decisions

- `allowed_shells` is a unique array drawn from `bash`, `powershell`, and `zsh` in the writer. It contains interpreter IDs, not host OS names. `cmd`, `sh`, `dash`, and `ksh` are not enabled in this format. Check the actual interpreter, including when selected by default. In a declared block, missing interpreter identity, an unsupported interpreter, or an interpreter not on the list means `deny`. Do not choose another shell or disclose the allowed list in the refusal.
- All enabled interpreters use the same ordered basic rules. Decompose input with the actual interpreter's grammar, including a separate grammar for zsh. Combine decisions for all constituent commands and known side effects. A fully understood command with no matching rule uses the block's explicit `allow`, `ask`, or `deny` fallback.
- In PowerShell, match cmdlet names case-insensitively, including known built-in aliases and their canonical cmdlets. Do not rewrite explicit executable paths as aliases or case-fold arguments as cmdlet names. Apply last-match order to each recognized spelling, combine explicit results for those spellings by restrictiveness, and apply the fallback only if none matches. Do not infer trustworthy meanings for member-defined aliases or functions.
- If decomposition is incomplete, no command is reliably identified, or a construct's effects cannot be understood (such as an unanalyzed pipeline, redirection, substitution, heredoc or nested interpreter), impose at least `ask`, or `deny` if the block fallback is `deny`. Honor any independently known deny, even when another part is uncertain. A known allow or an `allow` fallback cannot auto-approve the uncertain operation. A managed ask is one-time and human-only; if no human reply is possible, refuse to proceed.
- A v2 reader accepts up to 16 distinct shell IDs matching `[a-z][a-z0-9-]{0,31}` on the wire. An unfamiliar but well-formed ID is inert; it cannot enable any interpreter this reader cannot enforce. Never discard the enclosing shell block: a list containing only unknown identifiers denies all execution in this reader. Invalid identifiers, duplicates, and non-array values still invalidate the response.

## MCP and custom decisions

Classify calls from runtime provenance, not a caller-supplied name or whether a built-in appears in an editor. Category rule matching needs the full normalized permission key and every supplied constraint to match. A constraint miss skips the rule; it is not a deny and does not prevent a later rule or fallback from applying.

| Category | Covered calls | Extra rule field |
|---|---|---|
| `mcp_tools` | Direct and code-mode MCP calls use the same normalized `<server>_<tool>` key. Built-in MCP resource operations use the server-scoped key `<server>_*` in this category and keep their independent `read` check. | Optional `server: {url}` narrows the rule to a configured remote endpoint. There is no `server.command` or other predicate. |
| `custom_tools` | Plugins and registered custom tool files. Built-ins do not become custom even if their names would match. | Optional `source: "plugin" \| "project"`. `project` requires verified project-file origin. Unknown file origin can still fall under the category fallback or unconstrained rule, but cannot match a constrained exception. |

`server.url` is a 1 to 512 code unit URL glob. Use a literal `http` or `https` scheme and literal host with optional port, followed by an optional path pattern (omitted means `/`). Use a serialized URI path: ASCII letters and digits, `-._~!$&'()*+,;=:@/`, or `%` followed by two hex digits. The `*` wildcard is available in the path, not in the authority. Reject whitespace, backslashes, credentials, query strings, fragments, malformed escapes, and path dot segments in the constraint. Normalize the scheme and authority with standard URL parsing (including default-port removal); compare origins exactly and match the serialized path case-sensitively without percent-decoding it. A configured endpoint with credentials, query or fragment does not satisfy a URL-constrained rule. Local MCP servers and unavailable or invalid remote endpoint metadata never match a URL constraint. Name-only exceptions can still match local servers but do not prove server identity. Do not issue requests to a pattern or include endpoints or matched rules in policy refusals.

## Combining decisions

Compute each matched action independently, then take the strictest: `deny` > `ask` > `allow` > no decision. This applies across constituents of a shell operation, exact `tools` decisions (including `tools.bash`), applicable category or shell decisions, All OS and selected OS layers, all memberships, and independent local, MDM, sandbox and hard agent decisions. An exact tool rule cannot recategorize a call or overwrite a category decision. An allowed command does not grant access to an external directory. A managed allow never forces approval, and a local setting, persisted grant or unrestricted mode cannot weaken a managed ask or deny.

## Resolved member response

`GET /api/organizations/:organizationId/policy/permission` authenticates and checks direct membership and credential organization binding before returning a representation or considering a validator. Accept at most one `os` selector: `linux`, `macos`, `windows` or `other`. Omission and `other` both select All OS only. Clients report the executing backend OS, not the UI OS. A malformed or duplicate selector is an error.

Read the organization default links and the caller's current group links in one snapshot. A record with no applicable link contributes nothing. Deduplicate the selected records by policy ID and order them by that ID; for each Agent Permissions policy emit All OS first and then its matching OS addition if present. Preserve the internal order of rules. Keep layers separate, including neutral selected sets; omit `agent_permissions` if there are no selected layers. The response does not include `by_os`, source names/IDs, or other members' data. The configuration object is present only when it has at least one true flag. An enrolled organization with no effective attachments remains managed, for example:

```json
{"schema_version":2,"organization_id":"9d278969-5453-4ae3-a51f-a8d2274a7b56","managed":true,"revision":14,"max_age_seconds":300,"policy":{}}
```

| Field | Validation |
|---|---|
| `schema_version`, `managed` | Required discriminators. Accept only integer `2` with `true`, or integer `1` with `false` and an empty policy. |
| `organization_id` | Required GUID string; must match the authorized request and cache scope on the client. |
| `revision` | Required nonnegative safe integer. Not a validator or cache key. |
| `max_age_seconds` | Required positive integer up to 300; default server value 300. Clients can shorten, not extend it. |
| `policy` | Required strict object. Managed v2 accepts only optional `agent_permissions` and `client_configuration`. Neutral v1 accepts exactly `{}`. |
| `policy.agent_permissions` | Strict `{layers}` with 1 to 202 ordered layers. Each is a permission set plus its own required integer `schema_version: 2`, without `by_os`. |
| `policy.client_configuration` | Strict object with the same four flag names as authored configuration; at least one present flag and only literal `true` values. |

The disabled response is unchanged:

```json
{"schema_version":1,"organization_id":"9d278969-5453-4ae3-a51f-a8d2274a7b56","managed":false,"revision":14,"max_age_seconds":300,"policy":{}}
```

Reject invalid shapes and incompatible managed versions before accepting, storing, or reusing a response. This includes managed v1 (even with an empty policy or an old unexpired local entry), unsupported future managed versions, and mixed or missing layer versions. Do not turn version or policy errors into unmanaged state. A v1-only reader cannot enforce managed v2 and must report an update-required result. On Cloud, an applicable named record with an incompatible stored version or invalid document makes delivery unavailable, without a validator or replacement policy. Never silently skip the record, weaken the result or return `managed: false` because resolution failed. There is no managed-format negotiation or conversion.

## Bounds and conditional delivery

| Limit | Maximum |
|---|---|
| Tool keys in one permission set | 100 |
| Entries in each rule list | 100 |
| Pattern or URL constraint | 512 UTF-16 code units |
| Compact UTF-8 JSON per authored/stored `document` or resolved layer | 32 KiB |
| Selected layers in one response | 202 |
| Complete decompressed UTF-8 member response | 256 KiB |

The layer count allows up to 101 distinct Agent Permissions policies (one organization default plus up to 100 group attachments), each contributing an All OS layer and at most one selected OS layer. The stored document byte limit includes all OS sets, but not row metadata. The layer byte limit includes its version stamp. The member response byte limit includes the complete envelope and applies independently of the layer count. Cloud must produce a valid representation within every limit or fail without returning policy; do not truncate layers or rules to fit. Reject an oversized body at the reader boundary, before authorization against it.

The fixture file's `encoded` entries are raw JSON strings for parser boundary tests. Its `decisions` entries name the response to use and supply inputs and expected actions to a consumer test; `null` means no policy decision. `uncertain` supplies the evaluator with an incomplete-parse result for the known command, not shell syntax to run. The fixtures do not execute commands or contact endpoints.

For a valid `200`, send `application/vnd.kilo.permission-policy+json`, `Cache-Control: private, no-store, no-transform` and a strong opaque `ETag` scoped to authenticated account, organization, OS selector and the full serialized representation. Preserve isolation between explicit OS values and the generic request scope; an omitted selector and explicit `other` may have identical bodies but have distinct validator scopes. A tag from neutral or managed v1 cannot validate a managed v2 representation. A tag from another account, organization or selector cannot validate the response even when the body and revision coincide. Do not expose account identifiers in tags or derive a tag from `revision`.

An authenticated and authorized exact `If-None-Match` hit yields a bodyless `304` with the same tag. It renews freshness only for a compatible matching same-scope cached representation. A compatible expired entry can be conditionally refreshed with its exact tag, but do not use it for new managed authorization until revalidated. Cache by account, organization and the exact execution OS selector, with omission distinct from explicit `other`. Measure freshness from the last successful validation (not process start), and do not extend expiry on a transport, authorization, version or validation error.
