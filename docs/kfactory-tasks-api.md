# KFactory tasks API

This contract is for planning agents and transition consumers authoring prompt-first tasks through
the workspace-scoped KFactory API. All routes share the `/api/kfactory` prefix and require a current `can_access_factory` grant on
an active, unblocked human account plus a browser session or device-session bearer token. One grant
covers the signed-in user's Personal workspace and every organization where they have an active
membership. Omit `X-KiloCode-OrganizationId` for Personal (`user:<caller id>`) or send the canonical
lowercase organization UUID in `X-KiloCode-OrganizationId` for an organization (`org:<organization id>`)
on every call, including list pages, cursors, downloads and idempotent retries; organization calls
must match any signed credential binding and live membership. A missing, duplicated, malformed,
mismatched, foreign or ambiguous scope, an ungranted account or a wrong-workspace reference returns
the same non-disclosing `404` and never falls back to Personal. Identity and workspace ownership come
only from authentication and the explicit scope selection; owner, actor and user IDs are never
accepted from request parameters or bodies, and content IDs, object keys and provider URLs are never
accepted or returned. The signed-in user remains the actor for authorship, assertions, receipts and
journal entries. Responses use `Cache-Control: private, no-store`.

Authentication failures preserve the shared auth response (status `400`, `401`, `403`, or `503`
with its JSON body and any retry metadata) under `private, no-store`. KFactory-off, denied-permission
and unavailable admission refusals are empty `404` or `503` responses. Browser-session task writes
and previews additionally require the app-origin proof and `Content-Type: application/json`;
device-session bearer tokens are exempt from that browser-only check.

A task is a private root record, never a child of a shared Plan. Its prompt, milestone
instructions, exit criteria, unit descriptions and checklist labels are immutable private text
revisions stored in KFactory private Blob through owner-owned `content_versions`; KFactory PostgreSQL
stores owners, pins, stable IDs, positions, states, condition bindings and revision references. No
fixed PRD column, document or repository is required. Saving or editing a task never creates,
connects or publishes a Cloud Agent profile and never executes a transition or launches work.

Optional versioned task and unit text documents are documented in
[kfactory-documents-api.md](kfactory-documents-api.md). On-demand task and unit machine advancement,
readiness projection and planning assertions are documented in
[kfactory-transitions-api.md](kfactory-transitions-api.md).

## Data shapes

Task summary (returned by writes and list; metadata only, no text):

```json
{
  "id": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "version": 2,
  "currentRevisionId": "7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a",
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "machineVersion": 1,
  "createdAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:01:00.000Z"
}
```

Task read (`GET /tasks/{taskId}`) adds the revision index, current text and derived graph:

```json
{
  "id": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "version": 2,
  "currentRevisionId": "7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a",
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "machineVersion": 1,
  "createdAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:01:00.000Z",
  "revisions": [
    {
      "id": "0f2d1d98-7c51-4e44-b3ab-24ad5a7f6d8f",
      "version": 1,
      "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
      "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
      "machineVersion": 1,
      "createdAt": "2026-12-22T00:00:00.000Z"
    },
    {
      "id": "7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a",
      "version": 2,
      "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
      "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
      "machineVersion": 1,
      "createdAt": "2026-12-22T00:01:00.000Z"
    }
  ],
  "taskMachineVersion": 1,
  "state": "pending",
  "prompt": "Plan and build the private automation feature.",
  "milestones": [
    {
      "id": "foundation",
      "position": 0,
      "plan": "Implement the data model and API.",
      "exitCriteria": "Task authoring round-trips through a fresh client.",
      "outline": false
    },
    {
      "id": "proof",
      "position": 1,
      "plan": null,
      "exitCriteria": null,
      "outline": true
    }
  ],
  "units": [
    {
      "id": "A",
      "position": 0,
      "milestoneId": "foundation",
      "description": "Implement the task store.",
      "machineVersion": 1,
      "state": "pending",
      "version": 1,
      "checklist": [
        {
          "id": "schema",
          "position": 0,
          "label": "Add the additive migration.",
          "done": false,
          "completedBy": null,
          "completedAt": null
        }
      ],
      "conditions": []
    },
    {
      "id": "B",
      "position": 1,
      "milestoneId": "foundation",
      "description": "Implement task reads.",
      "machineVersion": 1,
      "state": "pending",
      "version": 1,
      "checklist": [],
      "conditions": [
        { "condition": "builtin:work_item_state", "workItemId": "A", "state": "done" }
      ]
    },
    {
      "id": "C",
      "position": 2,
      "milestoneId": "foundation",
      "description": "Implement task edits.",
      "machineVersion": 1,
      "state": "pending",
      "version": 1,
      "checklist": [],
      "conditions": [
        { "condition": "builtin:work_item_state", "workItemId": "A", "state": "done" }
      ]
    },
    {
      "id": "D",
      "position": 3,
      "milestoneId": "proof",
      "description": "Verify both branches together.",
      "machineVersion": 1,
      "state": "pending",
      "version": 1,
      "checklist": [],
      "conditions": [
        { "condition": "builtin:work_item_state", "workItemId": "B", "state": "done" },
        { "condition": "builtin:work_item_state", "workItemId": "C", "state": "done" }
      ]
    }
  ],
  "graph": {
    "roots": ["A"],
    "children": { "A": ["B", "C"], "B": ["D"], "C": ["D"], "D": [] },
    "prerequisites": { "A": [], "B": ["A"], "C": ["A"], "D": ["B", "C"] },
    "joins": ["D"],
    "ready": ["A"],
    "waiting": {
      "B": [
        {
          "condition": "builtin:work_item_state",
          "workItemId": "A",
          "expectedState": "done",
          "currentState": "pending",
          "reason": "work_item_state_unsatisfied"
        }
      ],
      "C": [
        {
          "condition": "builtin:work_item_state",
          "workItemId": "A",
          "expectedState": "done",
          "currentState": "pending",
          "reason": "work_item_state_unsatisfied"
        }
      ],
      "D": [
        {
          "condition": "builtin:work_item_state",
          "workItemId": "B",
          "expectedState": "done",
          "currentState": "pending",
          "reason": "work_item_state_unsatisfied"
        },
        {
          "condition": "builtin:work_item_state",
          "workItemId": "C",
          "expectedState": "done",
          "currentState": "pending",
          "reason": "work_item_state_unsatisfied"
        }
      ]
    }
  }
}
```

- `revisions` is the ascending revision index. Each revision is immutable; old text and pins remain
  readable through the revision route and are never rewritten by later edits or repins.
- `milestones` are optional ordered groups. `plan` and `exitCriteria` are optional immutable text;
  `outline: true` marks a milestone that is intentionally not detailed yet. Membership is not a
  scheduling edge.
- `units` contains each unit once, ordered by `position`, with stable task-local IDs. `milestoneId`
  is `null` for a direct ungrouped unit; no synthetic milestone is created.
- `checklist` items are informational only and never gate a transition. `completedBy` and
  `completedAt` attribute the owner and time of a completion when `done` is true.
- `conditions` are dependency links expressed as `builtin:work_item_state` bindings, never start
  modes or order inference. Each binding checks the current state of another unit in the same task.
- `graph.roots` are units with no conditions. `graph.children` maps each prerequisite to dependent
  units; `graph.prerequisites` maps each unit to distinct prerequisite unit IDs; `graph.joins` are
  units with more than one distinct prerequisite. `graph.ready` units have every condition satisfied
  by current unit states; `graph.waiting` maps each waiting unit to structured unmet-condition reasons.
  Order is always positional and never implies a dependency.

Task and task revision reads also include `state` (the current task machine state) and
`taskMachineVersion` (the pinned task machine version); each unit includes `version`, its unit
instance row version used to guard transition commands. Task summaries and revision index entries
remain metadata-only and do not include `state`, `taskMachineVersion` or unit `version`.

A dependency binding has this stable transition-consumer shape:

```json
{
  "condition": "builtin:work_item_state",
  "workItemId": "A",
  "state": "done"
}
```

On edit bodies an optional `taskId` UUID may accompany a binding only as a verification input; it
must equal the task being edited and is rejected otherwise. It is not returned or stored. A binding
`state` must name a state declared by the pinned configuration revision's resolved workflow
`unitMachine.states`. Legacy configuration revisions without workflow defaults resolve to the fixed
default workflow states `pending`, `in-progress` and `done` (initial `pending`).

## Pins and legacy compatibility

A task revision pins `configurationId`, `configurationRevisionId` and `machineVersion` together with
the exact task graph. The configuration pin must reference an existing immutable revision owned by
the authenticated owner; a missing, mismatched or foreign configuration/revision is rejected as
`400 invalid_request` without revealing whether it exists.

Each task revision also pins the `machineVersion` it was created with; it defaults to the pinned
configuration revision's resolved workflow `unitMachine.version` and, when supplied, must equal it.
New units start in that workflow's `unitMachine.initial` state and unit `machineVersion` defaults to
the task machine version. On a pin edit, omitted task `machineVersion` and kept-unit machine
versions default to the newly resolved workflow version; kept units keep their previous state when
the new workflow declares it, otherwise they take the new workflow's initial state. Configuration
revisions saved before workflow defaults existed remain valid pins and resolve to the fixed legacy
workflow (unit machine version `1` with states `pending`, `in-progress`, `done`); their content is
never rewritten. Future workflow defaults must not change an existing task's pin. Repinning is
explicit: send both `configurationId` and `configurationRevisionId` together on an edit; omitting
pin fields keeps the previous pin.

## Routes

### `POST /api/kfactory/tasks`

Creates a task from a prompt and configuration pin. Required header: `Idempotency-Key`. Body:

```json
{
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "prompt": "Plan and build the private automation feature.",
  "machineVersion": 1,
  "milestones": [
    {
      "id": "foundation",
      "plan": "Implement the data model and API.",
      "exitCriteria": "Task authoring round-trips through a fresh client."
    },
    { "id": "proof", "outline": true }
  ],
  "units": [
    { "id": "A", "milestoneId": "foundation", "description": "Implement the task store." },
    {
      "id": "B",
      "milestoneId": "foundation",
      "description": "Implement task reads.",
      "conditions": [
        { "condition": "builtin:work_item_state", "workItemId": "A", "state": "done" }
      ]
    }
  ]
}
```

- `configurationId`, `configurationRevisionId` and non-empty `prompt` are required.
- `milestones`, `units` and `machineVersion` are optional. Omit `units` and `milestones` to save a
  prompt-only draft. A single unit with no `milestoneId` is a direct unit with no synthetic group.
- Milestone `plan` and `exitCriteria` are optional; `outline` defaults to `false`.
- Unit `milestoneId` is optional or `null`; `description` is required; `machineVersion` defaults to
  the task machine version; `checklist` defaults to `[]`; `conditions` defaults to `[]`.
- Checklist items have stable `id`, `label` and optional `done` (default `false`).
- `201`: task summary for version `1`. `200`: identical idempotent replay returning the stored summary.

Minimal one-unit task with zero documents and groups:

```json
{
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "prompt": "Keep one direct unit and no milestones.",
  "units": [{ "id": "only", "description": "Do the whole change directly." }]
}
```

### `GET /api/kfactory/tasks`

Owner-scoped task list ordered by `createdAt` then `id`. Summaries are metadata-only; use the item
route for current text and graph. Query parameters: `limit` (integer `1..100`) and `cursor` (opaque
`nextCursor` from the previous page). Supplying `limit` or `cursor` returns one page as
`{ "tasks": [TaskSummary, ...], "nextCursor": "<task id>" | null }`; when only `cursor` is supplied
the page size defaults to `20`. Omitting both parameters preserves the complete-list behavior and
returns `nextCursor: null` with every task. An invalid limit returns `400 invalid_request`; an
invalid, foreign or cross-owner cursor returns `400 invalid_cursor`.

### `GET /api/kfactory/tasks/{taskId}`

Returns the owner's task read: summary, ascending revision index, current prompt, milestones,
units, checklist, state and derived graph. Missing, invalid or foreign IDs return `404 not_found`.

### `POST /api/kfactory/tasks/{taskId}/preview`

Non-mutating validation of the same edit body used by `PATCH`. No `Idempotency-Key` is required, and
preview never stages or publishes content, creates a revision, appends a journal entry or changes
the task. Body:

```json
{
  "expectedVersion": 1,
  "prompt": "Updated prompt text.",
  "milestones": [
    { "id": "foundation", "plan": "Updated plan.", "exitCriteria": "Updated exit criteria." },
    { "id": "proof", "outline": true }
  ],
  "units": [
    { "id": "A", "milestoneId": "foundation", "description": "Updated unit text." }
  ]
}
```

`expectedVersion` is required and must match the current task version. If it is stale, preview
returns `409 stale_version` and makes no change. Response:

```json
{
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "currentVersion": 1,
  "proposedVersion": 2,
  "changed": true,
  "changes": [
    { "kind": "prompt", "action": "updated" },
    { "kind": "milestone", "id": "foundation", "action": "updated", "fields": ["plan", "outline"] },
    { "kind": "unit", "id": "A", "action": "updated", "fields": ["description"] }
  ],
  "graph": {
    "roots": ["A"],
    "children": { "A": [] },
    "prerequisites": { "A": [] },
    "joins": [],
    "ready": ["A"],
    "waiting": {}
  }
}
```

Change entries cover prompt, configuration pin, machine version, milestones, units, checklist
items and `builtin:work_item_state` condition bindings. Preview contains no user text.

### `PATCH /api/kfactory/tasks/{taskId}`

Preview then apply the same edit. Required header: `Idempotency-Key`. Body fields are the same as
preview; additionally `configurationId` and `configurationRevisionId` must be supplied together to
repin explicitly, and `machineVersion` may be supplied only when it equals the pinned
configuration revision's resolved workflow `unitMachine.version`. At least one of `prompt`, pin
fields, `machineVersion`, `milestones` or `units` is required.

- `prompt` replaces the task prompt when present; omit it to keep the current prompt text.
- `milestones` replaces the entire ordered milestone list when present: include kept/updated/new
  milestones, change their array order to reorder, and omit removed milestones. Omit `milestones`
  to keep the previous milestone list.
- `units` replaces the entire ordered unit list when present: include kept/updated/new units and
  omit removed units. Omit `units` to keep the previous unit list. For an existing unit ID, the prior
  machine state is preserved; for an existing checklist item ID that remains `done: true`, the prior
  completion attribution is preserved. New `done: true` items record the authenticated owner and
  server time.
- Omitting a milestone `plan` or `exitCriteria` clears that field; omitting `checklist` or
  `conditions` on a provided unit sets that list to empty. A full replacement is explicit, not a
  merge.
- Preview and apply both revalidate schema, ownership, pins and the complete graph. Apply enforces
  `expectedVersion` inside a conditional PostgreSQL update and commits the new revision, structure,
  published content and journal entry atomically.

Responses:

- `200`: task summary for the new revision, or the stored summary on an identical replay.
- `400 invalid_request` / `invalid_idempotency_key`.
- `403 cross_origin_request` / `415 unsupported_media_type`: browser-session write refusal.
- `404 not_found`: missing, invalid or cross-owner task ID.
- `409 stale_version`: `expectedVersion` no longer matches; re-read and preview again.
- `409 idempotency_conflict`: the same key was used with a different normalized payload.
- `413 payload_too_large`, shared authentication failures, empty `404`/`503` admission refusals,
  `503 unavailable`.

Repin example:

```json
{
  "expectedVersion": 2,
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "8b82e2a1-0c0a-4b78-b709-1d1afca32f7a"
}
```

This creates version `3` with the new pin while version `2` still reads with the previous pin and
text; other tasks are untouched.

### `GET /api/kfactory/tasks/{taskId}/revisions/{revisionId}`

Returns the immutable task revision with exact prompt, milestone plans/exit criteria, unit
descriptions/conditions/checklists, states, pin, machine version, creation time and derived graph.
Returns `404 not_found` when either ID is invalid, belongs to another owner, or the revision belongs
to another task. Earlier revisions stay readable unchanged, including after repinning or editing.

### `GET /api/kfactory/tasks/{taskId}/journal`

Owner-scoped cursor read of task audit entries. Query parameters: `limit` (integer `1..100`, default
`20`) and `cursor` (opaque `nextCursor` from the previous page). The task must be owned by the caller
(`404 not_found` otherwise). A cursor from another owner or task returns `400 invalid_cursor`; an
invalid limit returns `400 invalid_request`.

```json
{
  "entries": [
    {
      "id": "b8b0e6a7-...",
      "timestamp": "2026-12-22T00:01:00.000Z",
      "actor": { "kind": "user", "userId": "github-user-id" },
      "action": "revise_task",
      "target": "task:0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
      "outcome": "accepted",
      "planId": null,
      "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
      "taskRevisionId": "7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a",
      "version": 2
    }
  ],
  "nextCursor": null
}
```

Actions are `create_task` and `revise_task`; document writes append `create_document`,
`revise_document` and `retire_document` entries with `documentId` and `documentRevisionId` as
documented in [kfactory-documents-api.md](kfactory-documents-api.md); message writes append
`create_message` entries with `target: "message:<messageId>"` and optional `documentId` /
`documentRevisionId` attribution as documented in
[kfactory-messages-api.md](kfactory-messages-api.md). Entries contain who changed which
task/revision/message at which version, action, target, outcome and timestamps only. They never
contain prompt, milestone, unit, checklist, document, message or other user text, content IDs,
object keys or provider URLs. Previews, stale edits, rejected requests and idempotent replays add
no journal entries.

## Graph validation and references

Create, preview and apply all validate the complete combined task graph before any content is
staged or committed. Rejected with `400 invalid_request`:

- duplicate milestone IDs, duplicate unit IDs, duplicate checklist item IDs within a unit, or
  duplicate condition bindings within a unit;
- a unit referencing a missing `milestoneId`;
- a condition with a non-allowlisted key (only `builtin:work_item_state` is accepted), an unknown
  prerequisite state for machine version `1`, a dangling or foreign-task `workItemId`, a `taskId`
  that is not this task on edit, a cross-owner task reference, or a self-reference;
- any dependency cycle across all units, including ungrouped units;
- a forward-milestone reference: a unit in a milestone cannot require a unit in a later milestone.
  References among ungrouped units and from a unit to a unit in the same or an earlier milestone
  are allowed. Ungrouped units may reference or be referenced by any unit in the same task.
- array order never creates or implies a dependency.

A unit may reference two prerequisites independently and a join unit may reference both once;
each unit is stored once and returned once.

## Idempotency and concurrency

- Writes require an `Idempotency-Key` header: 1 to 200 printable ASCII characters without spaces
  (`\x21-\x7E`). Keys are scoped to the authenticated owner and write operation (`tasks.create` or
  `tasks.revise`).
- Create fingerprint covers the normalized payload including defaults for omitted
  `machineVersion`, milestones, units, checklist and conditions. Revise fingerprint covers
  `{ taskId, expectedVersion, prompt?, configurationId?, configurationRevisionId?, machineVersion?,
  milestones?, units? }` with normalized defaults for provided collections.
- Reusing a key with the same payload replays the stored metadata-only summary without creating
  another revision, node copy or journal entry. Reusing a key with a different payload returns
  `409 idempotency_conflict`. Staged content from a racing duplicate, conflict, stale edit or failed
  write is discarded; ready content referenced by earlier revisions is never deleted.
- Apply uses a conditional update on `(task id, owner, version)` in one PostgreSQL transaction with
  the new revision snapshot, published content and journal entry. Two clients racing the same
  `expectedVersion` produce one winner and one `409 stale_version`; the stale preview made no change.
  Retrying after a stale conflict with the new expected version creates one next revision without
  duplicate unit nodes, content references or journal entries.
- A failed staged upload or transaction rollback leaves the previous current revision and all older
  revisions readable and unchanged. Writes return metadata-only summaries; idempotency records never
  store task text.

## Payload and content limits

| Limit | Value |
|---|---|
| Request body | 2 MiB (`2,097,152` bytes), enforced before JSON parsing; larger returns `413` |
| `prompt` | 1 to `100,000` characters when provided (required on create) |
| Milestone `plan` / `exitCriteria` | 1 to `100,000` characters each when provided |
| Unit `description` | 1 to `100,000` characters |
| Checklist item `label` | 1 to `1,000` characters |
| Stable IDs | 1 to `100` characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`; unique in scope |
| Milestones per task | 0 to `50` |
| Units per task | 0 to `200` |
| Checklist items per unit | 0 to `50` |
| Conditions per unit | 0 to `100` |
| Provided task text per request | at most `1,000,000` characters |
| Journal page | `limit` 1 to 100, default 20 |
| Task list page | `limit` 1 to 100, default 20 when paginating; omitted without `cursor` returns all tasks |

Text limits count JavaScript string characters (UTF-16 code units). Arrays are replaced in full
when provided, so the request budget covers the provided prompt and replaced milestone/unit/
checklist text. Task revision reads are bounded by these limits. There is no delete route in this
contract.

## Errors

KFactory route errors use `{ "error": "<code>" }` with `private, no-store` and nosniff headers.
Authentication failures are passed through from the shared auth layer and preserve their own status
and JSON body shape, still under `private, no-store`.

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_idempotency_key`, `invalid_cursor` (or preserved shared auth failure body) |
| 400, 401, 403, 503 | Shared auth failure response body (preserved JSON; private no-store; may include retry metadata) |
| 403 | `cross_origin_request` (browser-session origin proof missing or mismatched) |
| 404 | `not_found` (missing, foreign, or invalid IDs) or empty disabled/denied admission refusal |
| 409 | `stale_version`, `idempotency_conflict` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` (browser-session write/preview requires JSON) |
| 503 | `unavailable` (storage dependency unavailable; details are never disclosed) or empty access unavailable |

`HEAD` is rejected with `405` on every task route. Invalid payloads, graph violations and
missing/foreign/mismatched configuration pins return `400 invalid_request` on create, preview and
apply without staging content or revealing whether a referenced record exists elsewhere.
