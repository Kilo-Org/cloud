# KFactory transitions and assertions API

This contract covers on-demand task and unit machine advancement plus revocable owner assertions
through the workspace-scoped KFactory API. All routes share the `/api/kfactory` prefix and require a current `can_access_factory` grant on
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
Browser writes require the app-origin proof and JSON content type. Reads never write and never fire
transitions. There is no background advancement loop.

## Data shapes

Task reads (`GET /tasks/{taskId}`) and task revision reads include the current task machine state
and pinned task machine version; each unit includes its own row version:

```json
{
  "state": "planned",
  "taskMachineVersion": 1,
  "units": [
    {
      "id": "B",
      "machineVersion": 1,
      "state": "planned",
      "version": 1
    }
  ]
}
```

The existing task summary shape is unchanged. `version` on the task is the task row version; a unit
`version` is the unit instance row version used to guard unit-target commands.

`GET /tasks/{taskId}/transitions` projects readiness from the current immutable task revision and
the pinned configuration revision workflow. It evaluates local conditions live without writing:

```json
{
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "version": 4,
  "currentRevisionId": "7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a",
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "configurationRevisionId": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "consumerChangePolicy": "revalidate",
  "readyUnits": ["B", "C"],
  "task": {
    "target": { "kind": "task" },
    "state": "planned",
    "machineVersion": 1,
    "version": 4,
    "terminal": false,
    "graphReady": true,
    "dependencyWaitingReasons": [],
    "pendingEdges": [
      {
        "id": "start",
        "from": "planned",
        "to": "active",
        "priority": 1,
        "kind": "conditional",
        "ready": false,
        "conditions": [
          {
            "conditionId": "prd-present",
            "implementation": "builtin:document_role",
            "bindings": { "role": "prd" },
            "satisfied": false,
            "status": "unsatisfied",
            "reason": "document_role_missing",
            "evidence": {
              "satisfies": false,
              "role": "prd",
              "document": null
            }
          }
        ],
        "dependencyWaitingReasons": [],
        "driftBlocking": false,
        "waitingReasons": [
          {
            "kind": "condition",
            "conditionId": "prd-present",
            "status": "unsatisfied",
            "reason": "document_role_missing"
          }
        ]
      }
    ],
    "readyTransitions": [],
    "commandEdges": [],
    "waitingReasons": [
      {
        "kind": "condition",
        "conditionId": "prd-present",
        "status": "unsatisfied",
        "reason": "document_role_missing"
      }
    ],
    "evidence": [
      {
        "conditionId": "prd-present",
        "implementation": "builtin:document_role",
        "bindings": { "role": "prd" },
        "satisfied": false,
        "status": "unsatisfied",
        "reason": "document_role_missing",
        "evidence": {
          "satisfies": false,
          "role": "prd",
          "document": null
        }
      }
    ],
    "assertions": [],
    "drift": []
  },
  "units": []
}
```

Each unit entry has the same shape with `target: { "kind": "unit", "unitId": "B" }`, its own state,
unit machine version, unit instance `version`, task-dependency `graphReady`/waiting reasons,
consumer drift items and latest assertions.

- `pendingEdges` lists every transition leaving the current state ordered by ascending `priority`
  (`priority` is unique per source state). `kind` is `command` for an edge with no conditions and
  `conditional` otherwise.
- `readyTransitions` contains ready conditional edge IDs; `commandEdges` contains ready command
  edge IDs that require an explicit `transitionId` request.
- `waitingReasons` combine unsatisfied/unavailable conditions, task unit dependency conditions and
  blocking consumer drift. Conditions are AND within one edge; alternative edges express OR and are
  selected deterministically by priority.
- `readyUnits` contains non-terminal units whose declared task dependency conditions are satisfied,
  whose consumer drift is clear and that have at least one ready edge (conditional or command).
- `evidence` and each condition's `evidence` contain only IDs, versions, states, booleans and
  simulation labels. Documents, messages, checklists and prompt text never participate in readiness.
- `assertions` lists the latest manual assertion for each condition on that target. `drift` lists
  affected consumed documents with the pinned policy outcome.

### Condition implementations

| Implementation | Binding | Satisfied when |
|---|---|---|
| `manual:assertion` | `{}` | Latest planning assertion for this target and condition is asserted and any simulation binding still references the current accepted publication for its role. |
| `builtin:document_role` | `{ "role": "prd" }` | An active non-retired task-scoped or unit-scoped document's current revision has the role. A unit condition sees task-scoped and its own unit-scoped documents. |
| `builtin:handoff_present` | `{ "kind": "intermediate" }` | The unit's current handoff revision has the kind; on a task target, any unit's current handoff has the kind. |
| `builtin:artifact_accepted` | `{ "role": "contract" }` | A currently accepted artifact publication exists for the role. |
| `builtin:work_item_state` | `{ "state": "done" }` | On a task target, every unit is in the bound state (unavailable when the task has no units). On a unit target, every declared prerequisite unit is in the bound state; a unit with no declared prerequisites has no producer-state dependency and satisfies the condition vacuously. |

Unknown condition implementations, missing definitions, invalid references and unavailable data
return `status: "unavailable"` and a condition waiting reason, and never pass.

### Consumer drift policies

For each unit-consumed document, Factory compares the unit's latest consumption pin with the latest
publication of that document. When a newer publication exists, the pinned profile's
`consumerChangePolicy` applies:

| Policy | Effect on advancing the affected unit |
|---|---|
| `notify` | Exposed in `drift`; does not block. |
| `acknowledge` | Blocks until that consumption acknowledges the latest publication; an acknowledgment never substitutes for validation. |
| `revalidate` | Blocks until the consumer repins to the latest publication; old simulated validation remains stale when the accepted revision changes. |
| `block` | Blocks until the consumer repins to the latest publication. |

## Assertions

Organization-scope calls send `X-KiloCode-OrganizationId` with the same organization UUID on the assertion write and every follow-up read, transition or retry. `POST /tasks/{taskId}/assertions` records the authenticated user's assertion for a condition declared as
`manual:assertion` in the target instance's pinned task or unit machine. It requires an
`Idempotency-Key` header. Assertions live in the append-only `planning` namespace and are
revocable by appending a withdrawal. Builtin conditions and dependency conditions cannot be
asserted.

```bash
curl --fail --silent --show-error \
  -X POST \
  -H "Authorization: Bearer $FACTORY_DEVICE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: assert-deployment-B-v1" \
  -d '{
    "target": { "kind": "unit", "unitId": "B" },
    "conditionId": "deployment-asserted",
    "asserted": true,
    "expectedVersion": 4,
    "expectedAssertionVersion": 0,
    "simulation": {
      "contractPublicationId": "b6aa68c1-5f0c-42c1-8384-0a6ea27e37d1",
      "environment": "staging-sim",
      "build": "sim-build-42"
    }
  }' \
  "https://app.kilo.ai/api/kfactory/tasks/$TASK_ID/assertions"
```

```json
{
  "id": "72d04c09-0a53-4420-bd75-0f0f5d7dbe18",
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "taskVersion": 4,
  "target": { "kind": "unit", "unitId": "B" },
  "conditionId": "deployment-asserted",
  "implementation": "manual:assertion",
  "asserted": true,
  "version": 1,
  "namespace": "planning",
  "simulation": {
    "contractPublicationId": "b6aa68c1-5f0c-42c1-8384-0a6ea27e37d1",
    "contractDocumentId": "5c5e9ac6-0d20-4b70-99c4-0e2d7364e1c4",
    "contractDocumentRevisionId": "3a52d1ce-26c2-43c1-9f5f-04c3f0dcba67",
    "environment": "staging-sim",
    "build": "sim-build-42"
  },
  "createdBy": "user_abc",
  "createdAt": "2026-12-24T19:20:00.000Z"
}
```

- `target` is `{ "kind": "task" }` or `{ "kind": "unit", "unitId": "B" }`. The condition ID must be
  a `manual:assertion` condition declared by the corresponding pinned machine.
- `expectedVersion` must match the task row version. `expectedAssertionVersion` is `0` for the
  first assertion and must equal the latest assertion version for changes or withdrawals.
- `simulation` is optional for a boolean manual gate. When supplied, it must contain a publication
  that is currently the latest accepted publication for its document role; the assertion records
  the exact document revision, environment and build. If the accepted revision later changes, the
  assertion no longer satisfies any edge until a new assertion binds the current accepted revision.
- Withdraw with `asserted: false` and no `simulation`. A committed withdrawal is visible to the
  next advancing transaction; if it commits first, the edge cannot fire.
- Assertions and withdrawals append journal entries (`assert_condition` / `withdraw_assertion`)
  containing the authenticated actor, target, condition ID, assertion version and safe simulation
  metadata; no user text is recorded.
- Responses are `201` when applied, `200` on idempotent replay.

Errors: `400 invalid_request`, `400 invalid_idempotency_key`, `404 not_found`,
`409 stale_version`, `409 stale_assertion_version`, `409 idempotency_conflict`.

## Transitions

`POST /tasks/{taskId}/transitions` advances at most one edge on the requested task or unit instance
and requires an `Idempotency-Key` header.

Named command edge:

```bash
curl --fail --silent --show-error \
  -X POST \
  -H "Authorization: Bearer $FACTORY_DEVICE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: advance-A-complete-v2" \
  -d '{
    "target": { "kind": "unit", "unitId": "A" },
    "transitionId": "complete",
    "expectedVersion": 2,
    "expectedUnitVersion": 2
  }' \
  "https://app.kilo.ai/api/kfactory/tasks/$TASK_ID/transitions"
```

Conditional advance (omit `transitionId`; only conditional edges are considered and the highest
priority ready edge fires):

```json
{
  "target": { "kind": "unit", "unitId": "B" },
  "expectedVersion": 4,
  "expectedUnitVersion": 1
}
```

Task-target requests omit `expectedUnitVersion`; unit-target requests require it.

Fired response:

```json
{
  "fired": true,
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "taskVersion": 5,
  "currentRevisionId": "ceab2f5a-6a62-4d65-b5d0-56158b711913",
  "target": { "kind": "unit", "unitId": "B" },
  "transition": {
    "id": "start-validation",
    "from": "implementing",
    "to": "validating",
    "priority": 1
  },
  "state": "validating",
  "taskState": "planned",
  "unitVersion": 2,
  "firedAt": "2026-12-24T19:21:00.000Z",
  "evidence": [],
  "dependencyWaitingReasons": [],
  "drift": []
}
```

When no edge fires, the endpoint returns `200` with `fired: false`, `reason`
(`terminal`, `requires_command`, `waiting` or `blocked`), the current target state and pending edge
evidence/waiting reasons; it does not create a revision or journal entry.

- Each fire creates a new immutable task revision carrying the updated task or unit state, unit
  instance version and all prior text/pins, and increments the task version. Old revisions remain
  readable with historical states.
- Unit transitions also require all declared task unit dependency conditions to be satisfied.
  Those conditions retain the task API's `builtin:work_item_state` semantics; they do not infer
  ordering from text or checklist items.
- The transaction locks the task context and rechecks owner, task version, unit version, current
  state, dependency conditions, consumer drift and latest assertion revisions before firing. A
  stale version returns `409 stale_version` (task) or `409 stale_unit_version` (unit) and mutates
  nothing. Duplicate idempotency keys replay the stored response without advancing again.
- A committed withdrawal, replacement or revocation is re-read inside the transaction; a stale
  assertion evaluation never fires. Unknown/unavailable evaluators never pass.
- Every fired edge appends a `fire_transition` journal entry with the authenticated actor, target,
  transition ID, source/target states and safe evidence snapshot (condition evidence and drift
  metadata only, no text bodies).

Errors: `400 invalid_request`, `400 invalid_idempotency_key`, `404 not_found`,
`409 stale_version`, `409 stale_unit_version`, `409 transition_not_available`,
`409 idempotency_conflict`.

## Migration and rollout

Migration `0010_workflow_transitions_factory_api.sql` is additive: it adds
`task_revisions.task_state` with a workflow-initial backfill and default `open`,
`task_revision_units.version` default `1`, optional transition/assertion fields on `journal`, and
the append-only `manual_assertions` table (existing rows are untouched). Old releases ignore the
new columns and table, but an older release writing a task revision for a custom workflow omits
`task_state` and triggers the `'open'` default; task and transition reads resolve any task state not
declared by the pinned task machine to that machine's initial state, so such rows remain readable
and the next advanced or edited revision stores the resolved state. Rolling back the migration after
new writes discards planning assertions and transition-specific journal fields, so retain the
migration and table on rollback; if a full schema rollback is required, downgrade only after
confirming no active task relies on advanced states.
