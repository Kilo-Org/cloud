# KFactory configuration API

This contract is for task-pin and profile-publishing consumers of the workspace-scoped KFactory
API. For the published local planning skill, the editable starter prompt and reproducible workflow
examples, see [kfactory-local-planning.md](kfactory-local-planning.md). All routes share the `/api/kfactory` prefix and require a current `can_access_factory` grant on
an active, unblocked human account plus a browser session or device-session bearer token. One grant
covers the signed-in user's Personal workspace and every organization where they have an active
membership. Omit `X-KiloCode-OrganizationId` for Personal (`user:<caller id>`) or send the canonical
lowercase organization UUID in `X-KiloCode-OrganizationId` for an organization (`org:<organization id>`)
on every call, including list pages, cursors, downloads and idempotent retries; organization calls
must match any signed credential binding and live membership and must satisfy the organization's
live SSO policy. The SSO policy is checked on every organization-scoped call against the
credential's verified SSO provenance: when the organization's policy requires SSO, device-session
credentials lacking SSO proof and browser sessions without matching SSO provenance are refused
(and a misconfigured policy refuses them as well). An SSO policy refusal returns the same
non-disclosing `404` and never falls back to Personal; an unavailable SSO policy check returns an
empty `503`. A missing, duplicated, malformed, mismatched, foreign or ambiguous scope, an ungranted
account or a wrong-workspace reference returns the same non-disclosing `404` and never falls back to
Personal. Identity and workspace ownership come only from authentication and the explicit scope
selection; owner, actor and user IDs are never accepted from request parameters or bodies, and
content IDs, object keys and provider URLs are never accepted or returned. The signed-in user remains the actor for authorship, assertions, receipts and
journal entries. Responses use `Cache-Control: private, no-store`.

Authentication failures preserve the shared auth response (status `400`, `401`, `403`, or `503`
with its JSON body such as `{ "success": false, "error": "..." }` and any retry metadata) under
`private, no-store`. KFactory-off, denied-permission and unavailable admission refusals are empty
`404` or `503` responses; an organization SSO policy refusal returns an empty `404` and an
unavailable SSO policy check returns an empty `503`. Browser-session configuration writes
additionally require the app-origin proof (an `Origin` matching the app origin with no
`Sec-Fetch-Site` or `Sec-Fetch-Site: same-origin`, or no `Origin` with `Sec-Fetch-Site: same-origin`;
a matching `Origin` with a conflicting `Sec-Fetch-Site` is refused) and
`Content-Type: application/json`; device-session bearer tokens are exempt from that browser-only
check.

A configuration is a workspace-owned planning setup: one current immutable revision references an
editable orchestrator prompt, named skills and optional declarative workflow defaults. Prompt and
skill text is stored only in private Blob objects; KFactory PostgreSQL stores owners, version
numbers, content references and the validated workflow definition as structured JSON metadata.
Saving a configuration never creates, connects or publishes a Cloud Agent profile and never
launches work. Cloud Agent profile binding and publication exist only in the Personal workspace;
organization-scope configuration reads expose no binding metadata and bind/publish requests return
`409 profile_personal_only`.

## Data shapes

Configuration summary (returned by writes, list and item reads; no prompt or skill text):

```json
{
  "id": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "version": 2,
  "currentRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "createdAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:01:00.000Z"
}
```

Immutable revision read (contains text read from private Blob; skills are sorted by name, and
`workflow` is the stored definition or the fixed legacy default):

```json
{
  "id": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "version": 2,
  "createdAt": "2026-12-22T00:01:00.000Z",
  "prompt": "You are the orchestrator ...",
  "skills": [{ "name": "milestone-planning", "text": "# Milestone planning ..." }],
  "workflow": {
    "schemaVersion": 1,
    "decompositionStrategy": "single_unit",
    "consumerChangePolicy": "notify",
    "documentRoles": [],
    "contextSelectors": [],
    "taskMachine": { "...": "..." },
    "unitMachine": { "...": "..." }
  }
}
```

`version` is the configuration version and the revision's monotonic revision number. A new
configuration starts at version `1` with an immutable revision containing the editable starter
orchestrator prompt, an empty skill list and either the supplied workflow definition or no stored
definition (resolved to the legacy default). Edits create version `N + 1` and a new immutable
revision ID; earlier revisions, their text and their workflow behavior remain readable unchanged.

Profile binding response (no prompt or skill text):

```json
{
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "profile": {
    "id": "a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21",
    "name": "Dedicated KFactory profile",
    "created": true
  },
  "status": "connected",
  "createdAt": "2026-12-22T00:02:00.000Z",
  "updatedAt": "2026-12-22T00:02:00.000Z"
}
```

Publication result (no prompt or skill text; `items` are the currently known managed Cloud
instruction/skill identities, ordered instruction then skills by name):

```json
{
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "revisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "profileId": "a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21",
  "status": "confirmed",
  "items": [
    { "kind": "instruction", "name": "factory-prompt", "id": "6f1a4f5e-2e75-4c70-9f3e-7f9a23b1c4d2" },
    { "kind": "skill", "name": "milestone-planning", "id": "0a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d" }
  ],
  "confirmedRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "confirmedAt": "2026-12-22T00:03:00.000Z",
  "issues": []
}
```

A `partial` result has `status: "partial"`, retains the previous `confirmedRevisionId` and
`confirmedAt` (both `null` before the first confirmation), and lists `issues` such as
`{ "kind": "skill", "name": "milestone-planning", "reason": "readback_mismatch" }`. Issue kinds are
`profile`, `instruction`, or `skill`; reasons are `profile_unavailable`, `missing_after_sync`,
`readback_mismatch`, `not_removed`, or `readback_failed`. A partial result is not a confirmed
publication; the owner must retry the same revision after resolving the reported issue.

## Routes

### `POST /api/kfactory/configurations`

Creates a configuration with the starter prompt. Required header: `Idempotency-Key`. The body is
optional, `{}`, or `{ "workflow": WorkflowDefinition }` (unknown fields are rejected; see
[Workflow defaults](#workflow-defaults)). Omitting `workflow` stores no definition, so the revision
resolves to the legacy default.

- `201`: configuration summary for the created version `1` revision.
- `200`: replay of the same idempotent create, returning the stored summary.
- `400 invalid_idempotency_key` / `invalid_request`.
- `403 cross_origin_request` / `415 unsupported_media_type`: browser-session write origin or
  content-type refusal.
- `409 idempotency_conflict`: the same key was used for a different request.
- `413 payload_too_large`, `400`/`401`/`403`/`503` authentication failure, empty `404`/`503`
  admission refusal, `503 unavailable`.

### `GET /api/kfactory/configurations`

Returns `{ "configurations": [ConfigurationSummary, ...] }` for the authenticated owner, ordered by
`createdAt` then `id`. There is no cursor on this list in M0; each response is bounded by the
owner's configurations.

### `GET /api/kfactory/configurations/{configurationId}`

Returns the owner's configuration summary, or `404 not_found` for a missing, invalid or foreign ID.
Use the revision route to read prompt and skill text.

### `PATCH /api/kfactory/configurations/{configurationId}`

Version-guarded edit. Required header: `Idempotency-Key`. Body:

```json
{
  "expectedVersion": 1,
  "prompt": "Updated orchestrator prompt",
  "skills": [
    { "name": "milestone-planning", "text": "# Updated skill text" },
    { "name": "dependency-review", "text": "# New skill text" }
  ]
}
```

- `expectedVersion` is required and must equal the current configuration version.
- At least one of `prompt`, `skills` or `workflow` is required.
- `prompt` replaces the orchestrator prompt when present; omit it to keep the current prompt.
- `skills` replaces the entire named-skill set when present: include kept/updated skills, add new
  names, and omit removed names. Omit `skills` to keep the current skill set. Skill names are
  stable; each revision exposes a full snapshot.
- `workflow` replaces the revision's declarative workflow defaults when present. Send a complete
  validated definition (see [Workflow defaults](#workflow-defaults) for the schema and examples);
  send `null` to clear the stored definition back to the fixed legacy default. Omit `workflow` to
  keep the previous revision's definition, including a legacy revision that had none. A
  prompt-only or skill-only edit therefore never changes workflow behavior.
- `200`: configuration summary for the new revision, or the stored summary on an identical replay.
- `400 invalid_request` (missing fields, duplicate skill names, schema/limit violation) /
  `invalid_idempotency_key`.
- `403 cross_origin_request` / `415 unsupported_media_type`: browser-session write origin or
  content-type refusal.
- `404 not_found`: missing, invalid or cross-owner configuration ID.
- `409 stale_version`: `expectedVersion` does not match the current version; re-read and retry.
- `409 idempotency_conflict`: the same `Idempotency-Key` was reused for a different request payload
  for this owner.
- `413 payload_too_large`, `400`/`401`/`403`/`503` authentication failure, empty `404`/`503`
  admission refusal, `503 unavailable`.

### `GET /api/kfactory/configurations/{configurationId}/revisions/{revisionId}`

Returns the immutable revision read for an owner-owned configuration and matching revision ID.
Returns `404 not_found` when either ID is invalid, belongs to another owner, or the revision belongs
to another configuration. This is the version-specific read for task pins and profile publishing.
The returned revision never changes, even after later edits; a failed upload or rejected edit leaves
the prior current revision and this revision readable.

### `POST /api/kfactory/configurations/{configurationId}/profile`

Explicitly creates or connects one dedicated personal Cloud Agent profile for this configuration.
Required header: `Idempotency-Key`. Body is exactly one of:

```json
{ "create": { "name": "Dedicated KFactory profile" } }
```

```json
{ "connect": { "profileId": "a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21" } }
```

- `create` creates a personal user-owned profile with a preallocated ID. It never sets or changes
  the default profile and never adds variables, commands or other content. Profile creation uses
  the existing Cloud profile owner cap and per-owner unique-name rule.
- `connect` links an existing personal profile owned by the caller. Organization-owned profiles,
  missing/foreign profiles and profiles already bound to another configuration are refused. A
  configuration has at most one bound profile and a profile has at most one configuration binding.
- `201`: binding response for a created profile or newly connected profile.
- `200`: stored binding response on an identical idempotent replay.
- `400 invalid_request` / `invalid_idempotency_key`, `403 cross_origin_request`,
  `415 unsupported_media_type`, `413 payload_too_large`, admission/auth failures.
- `404 not_found`: missing or foreign configuration/profile ID (a malformed path configuration ID also
  returns `not_found`; a malformed body `profileId` returns `400 invalid_request`).
- `409 configuration_already_bound`: this configuration already has a binding (or an unfinished
  create with a different name). A binding whose own profile no longer exists may be replaced by
  this route.
- `409 profile_already_bound`: the target profile is already bound to another configuration.
- `409 profile_not_personal`: the target profile is organization-owned.
- `409 profile_personal_only`: the configuration belongs to an organization workspace; profile binding is available only in Personal.
- `409 profile_name_conflict`: the requested name already exists for the owner's profiles.
- `409 profile_limit_reached`: the owner's Cloud profile count is at the existing cap.
- `409 idempotency_conflict`: the same `Idempotency-Key` was reused for a different request.
- `503 unavailable`: a dependency failed; a create whose profile may have been written can be
  reconciled by replaying the same request and key.

### `POST /api/kfactory/configurations/{configurationId}/publish`

Explicitly publishes one immutable revision to the bound personal profile. Required header:
`Idempotency-Key`. Body:

```json
{ "revisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a" }
```

Only the selected revision's prompt and named skills are projected, forward-compatibly ignoring any
extra revision or skill fields. The prompt is written as the managed Cloud instruction
`factory-prompt` (materialized as `.kilocode/rules/factory-prompt.md`); each skill is written as a
managed custom Cloud skill with its name and markdown text and enabled state. `rules`, `messages`,
`files`, `handoffs`, workflow policy, task knowledge, variables, commands, MCP servers, agents,
profile metadata and defaults are never copied or changed. Publishing never changes configuration
versions, revisions, task pins or the bound profile's default flag, and never launches a session.

- `200`: publication result with `status: "confirmed"` or `status: "partial"`, plus current known
  managed `items`, `confirmedRevisionId`, `confirmedAt` and `issues`. The exact selected immutable
  revision is confirmed only when the managed instruction and every selected skill exist with the
  expected name, content, source type and enabled state and managed skills removed from the selection
  are gone; the result is verified by read-back before confirmation.
- `200` replay of the same idempotent request returns the stored confirmed result once without new
  Cloud writes, journal entries or duplicate profile entries. A `partial` result is not stored as a
  completed response so retrying the same revision reconciles the already-applied managed items by
  identity/read-back before applying the rest.
- `400 invalid_request` / `invalid_idempotency_key`, `403 cross_origin_request`,
  `415 unsupported_media_type`, `413 payload_too_large`, admission/auth failures.
- `404 not_found`: missing or foreign configuration/revision ID (a malformed path configuration ID
  also returns `not_found`; a malformed body `revisionId` returns `400 invalid_request`).
- `409 profile_not_bound`: no connected profile binding exists for this configuration.
- `409 profile_deleted`: the bound profile no longer exists or is no longer owned by the caller.
- `409 profile_personal_only`: the configuration belongs to an organization workspace; profile publication is available only in Personal.
- `409 reconciliation_required`: an earlier `pending`/`partial` publication targets a different
  revision; retry that reported `revisionId` to reconcile before publishing another revision. The
  body is `{ "error": "reconciliation_required", "revisionId": "<pending-or-partial-revision>" }`.
- `409 name_collision`: an unmanaged Cloud instruction/skill already uses a name selected by the
  revision (for example an existing `factory-prompt` instruction or a skill with the same name). The
  body is `{ "error": "name_collision", "conflicts": [{ "kind": "skill", "name": "...", "reason":
  "existing_unmanaged" }] }`.
- `409 outside_edit`: a managed instruction/skill was changed or deleted outside KFactory and no
  longer matches the last confirmed publication. The body is `{ "error": "outside_edit", "conflicts":
  [{ "kind": "instruction", "name": "factory-prompt", "reason": "modified" | "missing" }] }`.
- `409 profile_limit_reached`: applying the projection would exceed the existing personal profile
  instruction or skill caps (including existing unrelated profile content).
- `409 idempotency_conflict`: the same `Idempotency-Key` was reused for a different request.
- `503 unavailable`: KFactory storage or read dependency unavailable; details are not disclosed.

Name-collision and outside-edit refusals happen before any Cloud mutation and leave managed
identities, publication state and unrelated profile content untouched.

### Command and conflict-recovery examples

Use a device-session bearer token or app-origin browser session in the Personal workspace; never paste tokens into shared logs. Organization-scope profile bind/publish requests return `409 profile_personal_only`.
Substitute your API base URL, configuration ID and profile/revision IDs:

```bash
curl -sS -X POST "$KILO_API_BASE/api/kfactory/configurations/$CONFIGURATION_ID/profile" \
  -H "Authorization: Bearer $KILO_PERSONAL_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: bind-1" \
  -d '{"create":{"name":"Dedicated KFactory profile"}}'

curl -sS -X POST "$KILO_API_BASE/api/kfactory/configurations/$CONFIGURATION_ID/publish" \
  -H "Authorization: Bearer $KILO_PERSONAL_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: publish-rev-1" \
  -d '{"revisionId":"'$REVISION_ID'"}'
```

- `profile_name_conflict`: choose another dedicated profile name or delete/rename the existing
  profile with that name in the Cloud profile editor, then retry with a new idempotency key.
- `name_collision`: rename or delete the unmanaged conflicting instruction/skill in the Cloud
  profile editor, or select a revision whose skill names do not collide, then retry publish.
- `outside_edit` with `modified`: restore the managed instruction/skill to the last confirmed
  content (or delete the modified item, then re-add it with the expected name and content), then
  retry publish. Do not overwrite unrelated profile content.
- `outside_edit` with `missing`: re-add the managed instruction `factory-prompt` or skill with the
  selected name and last confirmed (or selected) content, then retry publish. A deleted bound
  profile cannot be published; create or connect a replacement with `POST .../profile` (allowed when
  the bound profile is missing).
- `configuration_already_bound`: this configuration already has a live binding, and the API does not
  expose a binding read or unbind route. If the original bind response was lost, replay the original
  bind request with its idempotency key to recover the profile ID/name; if the bound profile was
  deleted, `POST .../profile` with a new create/connect request replaces the stale binding. To use a
  different existing profile while the current bound profile still exists, use that profile from its
  existing configuration or create/connect a separate dedicated profile for a new configuration.
- `profile_already_bound`: the target profile is bound to another configuration; create or connect a
  different dedicated personal profile for this configuration, or publish through the configuration
  that owns the target profile. The API does not expose a binding lookup or unbind route.
- `reconciliation_required`: publish the reported incomplete `revisionId` first; on success the
  previous attempt is fully reconciled and another revision can be published.
- `partial`: fix the reported item/profile issue (for example a deleted profile or item that failed
  read-back) and repeat the same publish request (a new key is allowed when the stored response was
  not confirmed); already matching managed items are adopted by identity/read-back rather than
  duplicated. If the same confirmation response is lost, repeat the same request and key to receive
  the stored confirmed result without duplicate writes.
- `503 unavailable` during `create`: repeat the same request and idempotency key; the server checks
  the preallocated profile ID in Cloud before creating again.
- A revoked `can_access_factory` grant, lost organization membership, an organization SSO policy
  refusal, or a mismatched, malformed or foreign scope returns an empty `404`; an unavailable SSO
  policy check or unavailable storage returns an empty `503`. Existing bindings and Cloud profile
  content are not modified.

### `GET /api/kfactory/configurations/{configurationId}/journal`

Owner-scoped cursor read of configuration audit entries. Query parameters: `limit` (integer
`1..100`, default `20`) and `cursor` (opaque `nextCursor` from the previous page). The configuration
must be owned by the caller (`404 not_found` otherwise). A cursor from another owner or
configuration returns `400 invalid_cursor`; an invalid limit returns `400 invalid_request`.

Response:

```json
{
  "entries": [
    {
      "id": "a6f4b5a6-...",
      "timestamp": "2026-12-22T00:01:00.000Z",
      "actor": { "kind": "user", "userId": "github-user-id" },
      "action": "revise_configuration",
      "target": "configuration:3fc551e5-4674-4258-abc8-3a21a75807ef",
      "outcome": "accepted",
      "planId": null,
      "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
      "revisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
      "version": 2
    }
  ],
  "nextCursor": null
}
```

Entries record who changed which configuration/revision at which version, action, target and
outcome. Configuration actions are `create_configuration` and `revise_configuration` (outcome
`accepted`). Profile actions are `create_configuration_profile` and
`connect_configuration_profile` (outcome `accepted`) and `publish_configuration_profile` (outcome
`confirmed` or `partial`). Profile bind journal entries carry the configuration's current revision
and version at bind time; publish entries carry the selected revision and its version. Entries
never contain prompt, skill, workflow or other user text.

## Workflow defaults

A configuration revision optionally pins declarative workflow defaults. The definition is
structured JSON metadata stored atomically with the immutable revision; it contains no executable
code, no prompt/skill text and no permissions. Every object is strict: unknown keys are rejected at
every nesting level, including attempted permission grants, code or command fields, model or runner
settings, capacity overrides and safety overrides. A profile cannot grant privileges or relax
limits.

Revision reads return the stored definition, or the fixed legacy default for revisions without one
(including every revision created before workflow defaults existed). Legacy definitions are never
rewritten. Definitions are bounded to 64 KiB; set-like bindings (document roles, context selectors,
condition semantic bindings, transitions per source priority) must be unique and unambiguous.

### Definition shape

The canonical TypeScript/Zod schema is exported as `kfactoryWorkflowDefinitionSchema` from
`apps/web/src/lib/kfactory/workflows.ts`; the review schema below is its version `1` contract.
Stored definitions normalize object key order and preserve submitted array order.

- `schemaVersion`: exactly `1`.
- `decompositionStrategy`: one of `single_unit`, `milestone_groups`, `parallel_branches`.
- `consumerChangePolicy`: one of `notify`, `acknowledge`, `revalidate`, `block` for consumers
  pinned to a changed publication or accepted revision.
- `documentRoles`: 0 to 32 unique role names available to documents and selectors.
- `contextSelectors`: 0 to 32 unique declarative essential-context selectors: `document_role`
  (`{ "selector": "document_role", "role": "..." }`), `handoff_kind`
  (`{ "selector": "handoff_kind", "kind": "intermediate" | "attempt" | "final" }`),
  `prerequisite_handoff_summary`, `previous_attempt_summary` or `unread_messages`.
- `taskMachine` and `unitMachine`: machine templates with the same shape:
  - `name`: unique name (distinct between task and unit); `version`: integer `1..1,000,000`.
  - `states`: 1 to 64 unique state names; `initial`: a declared state.
  - `terminal`: 1 to 64 unique declared states. Every non-terminal state must have a path to a
    terminal state.
  - `conditions`: 0 to 64 condition definitions. Condition IDs and non-manual condition semantic
    bindings must be unique within the machine.
  - `transitions`: 0 to 128 transitions `{ id, from, to, conditions, priority }`. Transition IDs
    are unique; `from` and `to` are declared states; `conditions` lists declared condition IDs of
    the same machine without duplicates; `priority` is an integer `1..1000` unique per source
    state; duplicate transition bindings are rejected.
  - Transition conditions are conjunctive. An empty condition list marks a user-command transition.
    Express OR with separate transitions to the same target; `priority` orders eligible
    transitions deterministically.

Names (machine, state, transition, condition and document role names) are 1 to 64 characters
matching `^[a-z0-9][a-z0-9-]*$`.

Condition implementations and typed bindings:

| Implementation | Bindings | Meaning |
|---|---|---|
| `manual:assertion` | `{}` | Revocable manual assertion keyed by the condition ID |
| `builtin:document_role` | `{ "role": RoleName }` | A document with the declared role exists; requires a `documentRoles` entry |
| `builtin:handoff_present` | `{ "kind": "intermediate" \| "attempt" \| "final" }` | A handoff of the given kind exists |
| `builtin:artifact_accepted` | `{ "role": RoleName }` | An accepted artifact/publication exists for the declared role; requires a `documentRoles` entry |
| `builtin:work_item_state` | `{ "state": StateName }` | The referenced producer/work item state is reached; `state` must name a `unitMachine` state |

Required document roles and handoff kinds per edge are declared by adding `builtin:document_role`
and `builtin:handoff_present` conditions to that transition's condition list.

### Legacy default

Revisions without stored workflow metadata resolve to this fixed definition (a linear manual flow
with no required documents, no extra context selectors and notify-only consumer policy):

```json
{
  "schemaVersion": 1,
  "decompositionStrategy": "single_unit",
  "consumerChangePolicy": "notify",
  "documentRoles": [],
  "contextSelectors": [],
  "taskMachine": {
    "name": "default-task",
    "version": 1,
    "states": ["open", "done"],
    "initial": "open",
    "terminal": ["done"],
    "conditions": [],
    "transitions": [
      { "id": "complete", "from": "open", "to": "done", "conditions": [], "priority": 1 }
    ]
  },
  "unitMachine": {
    "name": "default-unit",
    "version": 1,
    "states": ["pending", "in-progress", "done"],
    "initial": "pending",
    "terminal": ["done"],
    "conditions": [],
    "transitions": [
      { "id": "start", "from": "pending", "to": "in-progress", "conditions": [], "priority": 1 },
      { "id": "complete", "from": "in-progress", "to": "done", "conditions": [], "priority": 1 }
    ]
  }
}
```

### Quick-fix example

```json
{
  "schemaVersion": 1,
  "decompositionStrategy": "single_unit",
  "consumerChangePolicy": "notify",
  "documentRoles": [],
  "contextSelectors": [],
  "taskMachine": {
    "name": "quick-task",
    "version": 1,
    "states": ["open", "done"],
    "initial": "open",
    "terminal": ["done"],
    "conditions": [],
    "transitions": [
      { "id": "complete", "from": "open", "to": "done", "conditions": [], "priority": 1 }
    ]
  },
  "unitMachine": {
    "name": "quick-unit",
    "version": 1,
    "states": ["todo", "done"],
    "initial": "todo",
    "terminal": ["done"],
    "conditions": [],
    "transitions": [
      { "id": "complete", "from": "todo", "to": "done", "conditions": [], "priority": 1 }
    ]
  }
}
```

### PRD-driven example

```json
{
  "schemaVersion": 1,
  "decompositionStrategy": "milestone_groups",
  "consumerChangePolicy": "revalidate",
  "documentRoles": ["prd", "contract", "validation-note"],
  "contextSelectors": [
    { "selector": "document_role", "role": "prd" },
    { "selector": "document_role", "role": "contract" },
    { "selector": "prerequisite_handoff_summary" }
  ],
  "taskMachine": {
    "name": "prd-task",
    "version": 1,
    "states": ["open", "planned", "done"],
    "initial": "open",
    "terminal": ["done"],
    "conditions": [
      {
        "id": "prd-present",
        "implementation": "builtin:document_role",
        "bindings": { "role": "prd" }
      },
      {
        "id": "units-done",
        "implementation": "builtin:work_item_state",
        "bindings": { "state": "done" }
      }
    ],
    "transitions": [
      { "id": "plan", "from": "open", "to": "planned", "conditions": ["prd-present"], "priority": 1 },
      { "id": "complete", "from": "planned", "to": "done", "conditions": ["units-done"], "priority": 1 }
    ]
  },
  "unitMachine": {
    "name": "prd-unit",
    "version": 1,
    "states": ["draft", "implementing", "validating", "done"],
    "initial": "draft",
    "terminal": ["done"],
    "conditions": [
      {
        "id": "prd-present",
        "implementation": "builtin:document_role",
        "bindings": { "role": "prd" }
      },
      {
        "id": "contract-accepted",
        "implementation": "builtin:artifact_accepted",
        "bindings": { "role": "contract" }
      },
      {
        "id": "handoff-ready",
        "implementation": "builtin:handoff_present",
        "bindings": { "kind": "intermediate" }
      },
      {
        "id": "validation-note-present",
        "implementation": "builtin:document_role",
        "bindings": { "role": "validation-note" }
      }
    ],
    "transitions": [
      {
        "id": "submit-plan",
        "from": "draft",
        "to": "implementing",
        "conditions": ["prd-present"],
        "priority": 1
      },
      {
        "id": "validate",
        "from": "implementing",
        "to": "validating",
        "conditions": ["contract-accepted", "handoff-ready"],
        "priority": 1
      },
      {
        "id": "finish",
        "from": "validating",
        "to": "done",
        "conditions": ["validation-note-present"],
        "priority": 1
      }
    ]
  }
}
```

### Maximum-safe-parallel example

```json
{
  "schemaVersion": 1,
  "decompositionStrategy": "parallel_branches",
  "consumerChangePolicy": "revalidate",
  "documentRoles": ["contract", "validation-note"],
  "contextSelectors": [
    { "selector": "document_role", "role": "contract" },
    { "selector": "handoff_kind", "kind": "final" },
    { "selector": "prerequisite_handoff_summary" },
    { "selector": "unread_messages" }
  ],
  "taskMachine": {
    "name": "parallel-task",
    "version": 1,
    "states": ["open", "active", "done"],
    "initial": "open",
    "terminal": ["done"],
    "conditions": [
      {
        "id": "contract-accepted",
        "implementation": "builtin:artifact_accepted",
        "bindings": { "role": "contract" }
      },
      {
        "id": "units-done",
        "implementation": "builtin:work_item_state",
        "bindings": { "state": "done" }
      }
    ],
    "transitions": [
      {
        "id": "activate",
        "from": "open",
        "to": "active",
        "conditions": ["contract-accepted"],
        "priority": 1
      },
      { "id": "complete", "from": "active", "to": "done", "conditions": ["units-done"], "priority": 1 }
    ]
  },
  "unitMachine": {
    "name": "parallel-unit",
    "version": 1,
    "states": ["planned", "implementing", "validating", "done"],
    "initial": "planned",
    "terminal": ["done"],
    "conditions": [
      {
        "id": "contract-accepted",
        "implementation": "builtin:artifact_accepted",
        "bindings": { "role": "contract" }
      },
      {
        "id": "producer-complete",
        "implementation": "builtin:work_item_state",
        "bindings": { "state": "done" }
      },
      {
        "id": "deployment-asserted",
        "implementation": "manual:assertion",
        "bindings": {}
      },
      {
        "id": "validation-note-present",
        "implementation": "builtin:document_role",
        "bindings": { "role": "validation-note" }
      }
    ],
    "transitions": [
      {
        "id": "start-consumer",
        "from": "planned",
        "to": "implementing",
        "conditions": ["contract-accepted"],
        "priority": 1
      },
      {
        "id": "start-validation",
        "from": "implementing",
        "to": "validating",
        "conditions": ["deployment-asserted", "producer-complete"],
        "priority": 1
      },
      {
        "id": "complete",
        "from": "validating",
        "to": "done",
        "conditions": ["validation-note-present"],
        "priority": 1
      }
    ]
  }
}
```

## Idempotency and concurrency

- Writes require an `Idempotency-Key` header: 1 to 200 printable ASCII characters without spaces
  (`\x21-\x7E`). Keys are scoped to the authenticated owner and write operation.
- The request fingerprint covers the normalized payload: for edits,
  `{ configurationId, expectedVersion, prompt?, skills?, workflow? }` with skills sorted by name and
  workflow normalized to its stored key order. A create fingerprint is `{}` when workflow is
  omitted, or `{ workflow }` when supplied. Reusing a key
  with the same payload replays the stored response once without creating another revision or
  journal entry; any content staged by a racing duplicate, conflict, stale edit or failed write is
  discarded. Reusing a key with a different payload returns `409 idempotency_conflict`.
- A create replay returns the originally stored configuration summary (`200`) even if the
  configuration was edited later. An edit replay returns its original summary.
- Edits apply the version change with a conditional update in one PostgreSQL transaction with the
  new revision, skill rows and journal entry. A concurrent or stale edit returns
  `409 stale_version`; clients must re-read the latest configuration and retry with a new idempotency
  key or the new `expectedVersion` and payload.
- Profile binding fingerprints are `{ configurationId, mode: "create", name }` or
  `{ configurationId, mode: "connect", profileId }` under scope `configurations.bind_profile`.
  Profile publication fingerprints are `{ configurationId, revisionId }` under scope
  `configurations.publish_profile`. Replays return the stored binding or confirmed publication
  response without repeating effects or journal entries. Binding creation persists a pending intent
  with a preallocated Cloud profile ID before calling Cloud, and finalizes the binding and journal
  entry in one KFactory transaction; a retrying request re-reads that ID before creating again.
  Partial publication responses are not stored as completed idempotent results; retrying the same
  revision first reconciles pending managed identities and remote content by read-back. Managed
  identities and publication state are stored separately from configuration revisions and never
  increment configuration versions.

## Payload and content limits

| Limit | Value |
|---|---|
| Request body | 2 MiB (`2,097,152` bytes), enforced before JSON parsing; larger returns `413` |
| Profile name | 1 to `100` characters (existing Cloud personal profile name rule) |
| `prompt` | 1 to `100,000` characters |
| `skills` per configuration | 0 to `50` |
| Skill `name` | 1 to `100` characters matching `^[a-z0-9][a-z0-9-]*$`; unique within a revision |
| Skill `text` | 1 to `100,000` characters |
| Provided `prompt` + skill text per request | at most `500,000` characters |
| Maximum skill text in one revision | at most `500,000` characters (skills are replaced in full) |
| Maximum text in one revision | at most `600,000` characters (`100,000` prompt plus up to `500,000` skill text) |
| Workflow definition | at most `64 KiB` serialized JSON |
| Workflow name (machine/state/transition/condition/role) | 1 to `64` characters matching `^[a-z0-9][a-z0-9-]*$` |
| Workflow document roles / context selectors | 0 to `32` unique each |
| Workflow machine states / conditions / transitions | `1..64` states, `0..64` conditions, `0..128` transitions |
| Workflow machine version / transition priority | `1..1,000,000` / `1..1000` |
| Journal page | `limit` 1 to 100, default 20 |

Text limits count JavaScript string characters (UTF-16 code units). A request that changes skills
sends the complete skill set, so its skill text (plus any provided prompt) stays within the
500,000-character request cap. A later prompt-only edit can add up to 100,000 prompt characters
without resending skills, so one revision is bounded by 600,000 characters. Consumers should bound
reads. There is no delete or rename configuration route in this contract.

## Task-pin and profile consumer contract

- A task pins the chosen `configurationRevisionId` (and its `configurationId`) and reads that
  immutable revision for its work. Never resolve a historical task pin by following the mutable
  configuration's `currentRevisionId`; repinning must be an explicit owner action. Task and
  profile consumers use the revision's resolved `workflow` definition; revisions created before
  workflow defaults existed keep returning the fixed legacy default even after later edits.
- Profile publishing reads the selected immutable revision by ID, checks personal ownership and
  Cloud permissions separately, and copies the revision's prompt and named skills to the dedicated
  personal profile only on an explicit publish request. Saving a configuration never mutates
  Cloud profile tables, and isolated Cloud permission or profile conflicts do not alter
  configuration versions. Publish consumers that need workflow behavior read it from the
  immutable revision rather than re-deriving it from profile settings. The bound profile link and
  last verified publication are separate from the configuration and revision rows. Profile-only
  publication never changes task-pin data, configuration reads/edit history, profile defaults,
  unrelated profile content or settings, and never executes work.
- Published Cloud content is a copy, not the KFactory source of truth: the prompt is the managed
  `factory-prompt` instruction, each named skill is a managed custom skill, and later publishes
  update or remove only those managed identities after verifying remote read-back and rejecting
  name collisions or edits made outside KFactory. Cloud profile caps apply to the whole profile,
  including unrelated profile content.
- Revisions reference only privately staged `content_versions` rows owned by the configuration
  owner. Consumers must not accept caller-supplied content IDs, object keys or provider URLs.
- Journal reads are audit metadata only; consumers must not expect prompt, skill or workflow
  content there. Workflow conditions never grant permissions, run code or override safety limits;
  consumers must enforce their own authorization and limits.

## Errors

KFactory route errors use `{ "error": "<code>" }` with `private, no-store` and nosniff headers,
except structured conflict bodies listed above (`reconciliation_required` includes `revisionId`;
`name_collision` and `outside_edit` include `conflicts`). Authentication failures are passed through
from the shared auth layer and preserve their own status and JSON body shape (for example
`{ "success": false, "error": "..." }`), still under `private, no-store`.

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_idempotency_key`, `invalid_cursor` (or preserved shared auth failure body) |
| 400, 401, 403, 503 | Shared auth failure response body (preserved JSON such as `{ "success": false, "error": "..." }`; private no-store; may include retry metadata) |
| 403 | `cross_origin_request` (browser-session write origin proof missing or mismatched) |
| 404 | `not_found` (missing or foreign IDs, or invalid path configuration ID; malformed body IDs return `400 invalid_request`) or empty disabled/denied admission refusal, including an organization SSO policy refusal |
| 409 | `stale_version`, `idempotency_conflict`, `configuration_already_bound`, `profile_already_bound`, `profile_not_personal`, `profile_name_conflict`, `profile_limit_reached`, `profile_not_bound`, `profile_deleted`, `profile_personal_only`, `reconciliation_required`, `name_collision`, `outside_edit` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` (browser-session write requires JSON) |
| 503 | `unavailable` (storage dependency unavailable; details are never disclosed) or empty access unavailable, including an unavailable organization SSO policy check |

`HEAD` is rejected with `405` on the configuration routes. KFactory-off, denied-permission and
unavailable admission refusals are empty private `404`/`503` responses; an organization SSO policy
refusal is an empty private `404` and an unavailable SSO policy check is an empty private `503`.
Authentication failures return the shared auth response described above.
