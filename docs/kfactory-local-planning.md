# KFactory local planning workflow

This guide lets a local AI session plan, edit, resume and coordinate a private KFactory workspace
using a supported human credential in one workspace at a time (Personal or an organization) and
the workspace-scoped `/api/kfactory` HTTP API. The published instructions are the versioned
[kfactory-planning skill](kfactory-skills/kfactory-planning/SKILL.md)
(`kfactory-planning@2`) and the API contracts linked below. KFactory planning never launches work,
executes code, opens pull requests or delivers changes; the server enforces permissions and
workflow rules, and the local agent follows the task's pinned configuration revision.

To inspect the resulting plans in the read-only viewer, follow
[Local viewer development](kfactory-operations.md#local-viewer-development).

The API contracts are:

- [kfactory-configurations-api.md](kfactory-configurations-api.md): configurations, immutable
  revisions, editable prompt/skills and explicit profile binding/publication.
- [kfactory-tasks-api.md](kfactory-tasks-api.md): prompt-first tasks, milestones, units,
  conditions, preview/apply, immutable revisions and journal.
- [kfactory-documents-api.md](kfactory-documents-api.md): Markdown PRD, contracts, validation notes
  and immutable document revisions.
- [kfactory-transitions-api.md](kfactory-transitions-api.md): readiness projection, transitions,
  manual assertions and simulated deployment evidence.
- [kfactory-handoffs-api.md](kfactory-handoffs-api.md): artifacts, owner acceptance, consumer pins,
  drift, handoffs, discovery, context links and condition reads.
- [kfactory-messages-api.md](kfactory-messages-api.md): targeted questions, replies, blockers,
  results and updates that are informational only.

## Setup and authentication

Use a supported human credential: a browser session or a device-session bearer token. Unmarked
legacy bearer tokens, bot tokens, delegated credentials, Cloud Agent authorities, workload
credentials and proxied runtime credentials are rejected. The account must have current
`can_access_factory` permission on a confirmed Production deployment or local development outside
Vercel with a non-production `NODE_ENV`. Blocked or deleted users are refused. Each request
rechecks the primary account, the live organization membership for organization scope, and the
workspace owner, so cross-workspace, foreign and wrong-org IDs return `404`.

### Workspace scope: Personal and organization

One grant covers both Personal and organization workspaces:

- **Personal** is the signed-in user's own enabled account (`user:<caller id>`). Omit
  `X-KiloCode-OrganizationId`.
- **Organization** is any non-deleted organization where the caller has an active membership of
  any role (`org:<organization id>`). Send the canonical lowercase organization UUID in
  `X-KiloCode-OrganizationId` on **every** request, including paginated list reads, cursor
  continue, downloads, resume reads and idempotent retries. The signed-in user remains the actor
  for authorship, assertions, receipts and journal entries.
- Never mix workspaces in one task, document, handoff or workflow. A missing, duplicated,
  malformed, mismatched or foreign scope selection returns a non-disclosing `404` and never falls
  back to Personal. A bound credential whose organization differs from the explicit header is
  rejected. Organization requests require live membership: losing membership removes that
  organization's access immediately without deleting its data; revoking the grant removes all
  workspace access.
- Cloud Agent profile binding and publication (`POST .../profile`, `POST .../publish`) are
  Personal-only. They return `409 profile_personal_only` in organization scope; configurations,
  revisions, tasks, documents, messages, handoffs and journal reads work in both scopes.

Keep the credential in local secret storage or the environment. Never put it in prompts, task text,
documents, configs, repository files, chat, logs or shell history. For example, after exporting a
token from your secret manager into `KFACTORY_TOKEN` for the current process, one wrapper covers
both scopes (leave `KFACTORY_ORGANIZATION_ID` unset for Personal):

```bash
export KFACTORY_BASE_URL="${KFACTORY_BASE_URL:-https://app.kilo.ai}" # use the local origin supplied by the owner when testing locally
# Personal: leave KFACTORY_ORGANIZATION_ID unset/empty.
# Organization: export the canonical lowercase organization UUID.
# export KFACTORY_ORGANIZATION_ID="11111111-1111-4111-8111-111111111111"
api() {
  if [ -n "${KFACTORY_ORGANIZATION_ID:-}" ]; then
    curl --silent --show-error \
      -H "Authorization: Bearer $KFACTORY_TOKEN" \
      -H "X-KiloCode-OrganizationId: $KFACTORY_ORGANIZATION_ID" \
      "$@"
  else
    curl --silent --show-error \
      -H "Authorization: Bearer $KFACTORY_TOKEN" \
      "$@"
  fi
}

# Runnable scope check: returns the current Personal workspace or the selected organization
# workspace; `404` means denied, foreign or invalid scope.
KFACTORY_ORGANIZATION_ID= api "$KFACTORY_BASE_URL/api/kfactory/tasks"
api "$KFACTORY_BASE_URL/api/kfactory/tasks"
```

Workspace identity comes only from authentication and the explicit scope selection. Never send
`ownerId`, `userId`, `actor` or organization IDs in request bodies, and never probe another
workspace's UUIDs. If a credential was revoked, rotated, blocked or its account was deleted, shared
authentication returns its JSON `401`/`403` response; empty `404`/`503` responses apply to
KFactory-level denials (missing grant, membership loss, SSO refusal, scope mismatch or unavailable
storage) for a still-authenticated account. Stop instead of retrying with other credentials or
shell history.

## Install and load the versioned local planning skill

The published skill is [docs/kfactory-skills/kfactory-planning/SKILL.md](kfactory-skills/kfactory-planning/SKILL.md)
(version `kfactory-planning@2`, frontmatter `name: kfactory-planning`, `version: 2`). Copy the
directory into your local agent's skill location, for example:

```bash
mkdir -p .kilo/skills/kfactory-planning
cp docs/kfactory-skills/kfactory-planning/SKILL.md .kilo/skills/kfactory-planning/SKILL.md
```

Store the same text in the selected configuration revision's `skills` array. Skills replace the
whole set on edit; include kept skills and add or update names. Use an `Idempotency-Key` for the
write and the current configuration version as `expectedVersion`:

```bash
jq -n --rawfile skill docs/kfactory-skills/kfactory-planning/SKILL.md \
  --argjson expectedVersion "$CONFIG_VERSION" \
  '{expectedVersion: $expectedVersion, skills: [{name: "kfactory-planning", text: $skill}]}' \
| api -X PATCH \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: install-kfactory-planning-v2" \
  -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/configurations/$CONFIG_ID"
```

Read the pinned revision back to load the effective prompt, skills and workflow defaults:

```bash
api "$KFACTORY_BASE_URL/api/kfactory/configurations/$CONFIG_ID/revisions/$CONFIG_REVISION_ID"
```

The response contains `{ "id", "configurationId", "version", "prompt", "skills": [{ "name", "text" }],
"workflow" }`. For an existing task, always use its pinned `configurationRevisionId` from the
task read; do not silently follow the configuration's `currentRevisionId`. A repin requires both
`configurationId` and `configurationRevisionId` on an explicit, owner-directed `PATCH` task edit.
Old revisions remain readable unchanged.

## Editable default prompt

A new configuration starts at version `1` with the immutable revision containing this editable
starter orchestrator prompt, an empty skill list and the supplied workflow definition (or the
legacy default):

```text
You are the orchestrator for a private Software Factory planning workspace.

Clarify goals, constraints, assumptions and tradeoffs before proposing work. Record accepted decisions, rationale and open questions in the task PRD, and confirm the proposed direction before saving milestones.

Structure milestones with plans, exit criteria and work units whose dependencies form a branching tree, not a flat queue. Keep later milestones as outlines until their detail is validated.

Save drafts only when asked. Preview edits before applying them, respect the task's pinned configuration revision and machine version, and repin only on the owner's explicit direction.

Keep the owner in control: ask before connecting or publishing profile content, and never treat a saved revision, checklist change or finished run as authorization to deliver or execute work.

Call the KFactory API only with supported human authentication and the explicitly selected workspace scope. Send X-KiloCode-OrganizationId explicitly for organization workspaces (omitting it selects Personal) on every call, page, download and retry. Never ask the owner to paste credentials, tokens or secrets into prompts, files or chat, and never claim access to another owner's data.
```

Read it from the configuration revision and edit it by sending a new `prompt` with
`expectedVersion`; prompt-only edits keep skills and workflow untouched and create a new immutable
revision:

```bash
jq -n --argjson expectedVersion "$CONFIG_VERSION" \
  --arg prompt "You are the orchestrator for a private Software Factory planning workspace. Ask about goals and tradeoffs first." \
  '{expectedVersion: $expectedVersion, prompt: $prompt}' \
| api -X PATCH \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: edit-orchestrator-prompt-v2" \
  -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/configurations/$CONFIG_ID"
```

Saving a configuration never creates, connects or publishes a Cloud Agent profile. Connecting or
binding a profile (`POST .../profile`) and publishing a revision to it (`POST .../publish`) are
separate explicit actions available only in the Personal workspace; organization-scope calls
return `409 profile_personal_only`. Confirm with the owner before publishing profile content; never publish
from a local planning turn unless asked and confirmed.

## Pinned workflow examples

Choose one workflow definition per configuration, store it on the configuration revision when you
create the configuration, and pin the task to that revision. Do not apply one universal planning
template: the pinned revision's `workflow` declares decomposition strategy, document roles,
conditions and consumer change policy. Reproducible payloads matching the documented defaults are
in [docs/kfactory-examples/](kfactory-examples/) and the same definitions are published in
[kfactory-configurations-api.md#workflow-defaults](kfactory-configurations-api.md#workflow-defaults).

| Example | Strategy | Document roles | Use it for |
|:---|:---|:---|:---|
| `quick-fix` (`docs/kfactory-examples/quick-fix.workflow.json`) | `single_unit` | none | Simple work: accept a prompt and one direct unit with no PRD, milestone or group. |
| `prd-driven` (`docs/kfactory-examples/prd-driven.workflow.json`) | `milestone_groups` | `prd`, `contract`, `validation-note` | Structured planning: clarify tradeoffs, record a Markdown PRD, propose a detailed milestone and outline milestones, branches and joins. |
| `maximum-safe-parallel` (`docs/kfactory-examples/maximum-safe-parallel.workflow.json`) | `parallel_branches` | `contract`, `validation-note` | Parallel consumer work from an accepted contract publication with explicit simulated deployment assertions, revision invalidation and drift reconciliation. |

Create a configuration for a workflow and capture its pin (set `WORKFLOW_FILE` to each example
file in turn; the idempotency key changes with the workflow so distinct workflows never reuse the
same key):

```bash
WORKFLOW_FILE="quick-fix.workflow.json"
CONFIG=$(jq -n --slurpfile workflow "docs/kfactory-examples/$WORKFLOW_FILE" '{workflow: $workflow[0]}' \
  | api -X POST \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-config-${WORKFLOW_FILE%.workflow.json}" \
    -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/configurations")
CONFIG_ID=$(jq -r .id <<<"$CONFIG")
CONFIG_VERSION=$(jq -r .version <<<"$CONFIG")
CONFIG_REVISION_ID=$(jq -r .currentRevisionId <<<"$CONFIG")
```

The [quick-fix example](kfactory-configurations-api.md#quick-fix-example),
[PRD-driven example](kfactory-configurations-api.md#prd-driven-example) and
[maximum-safe-parallel example](kfactory-configurations-api.md#maximum-safe-parallel-example) in
[kfactory-configurations-api.md](kfactory-configurations-api.md) show the full JSON and workflow
defaults. Every example below uses these pinned rules rather than a generic template.

## Example: quick-fix prompt and one unit

Use the `quick-fix` configuration. This workflow has `decompositionStrategy: "single_unit"`, no
document roles and states `open -> done` on the task and `todo -> done` on the unit. For simple
work accept a prompt and one direct unit; do not create a PRD, milestone group or additional units.

A clarification-only turn is read-only. Ask concise questions in chat and do not call any write
endpoint, preview, message, checklist or profile publication until the owner confirms. Once
confirmed, create the task (using the exact pinned configuration revision):

```bash
TASK=$(jq -n --arg cid "$CONFIG_ID" --arg rid "$CONFIG_REVISION_ID" \
  '{configurationId: $cid, configurationRevisionId: $rid,
    prompt: "Fix the broken CSV export header.",
    units: [{id: "fix", description: "Correct the export header and add a regression check.",
             checklist: [{id: "verify", label: "Run the focused export test"}]}]}' \
  | api -X POST \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-quick-fix-task" \
    -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks")
TASK_ID=$(jq -r .id <<<"$TASK")
```

Read the task and confirm that there is no PRD, document group or milestone:

```bash
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID" | jq '{version, state, milestones, units, graph}'
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents" | jq '.documents'
```

The task has one unit (`fix`) and `milestones: []`; `GET /documents` returns `{ "documents": [] }`.
Clarification-only reads and previews leave the task version and journal unchanged.

Preview an edit before applying it. Preview validates the same body as `PATCH`, returns the
changed fields and proposed graph, and never creates a revision, stages content, appends a journal
entry or changes the task:

```bash
jq -n --argjson v 1 \
  '{expectedVersion: $v,
    units: [{id: "fix", description: "Correct the export header and add a regression check.",
             checklist: [{id: "verify", label: "Run the focused export test", done: true}]}]}' \
| api -X POST \
  -H "Content-Type: application/json" \
  -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/preview"
```

After confirmation, apply the same body with an `Idempotency-Key`:

```bash
jq -n --argjson v 1 \
  '{expectedVersion: $v,
    units: [{id: "fix", description: "Correct the export header and add a regression check.",
             checklist: [{id: "verify", label: "Run the focused export test", done: true}]}]}' \
| api -X PATCH \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: quick-fix-checklist-v2" \
  -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID"
```

On a stale edit or preview (for example reusing `expectedVersion: 1` after the detail was applied),
the API returns `409 stale_version`. Refresh with `GET /tasks/$TASK_ID`, re-read readiness, preview
the new change against the current version and only then apply it. Never overwrite a stale version
or blindly retry the old body. Checklist items are informational and never gate a transition; the
journal lists `create_task`, `revise_task` and other metadata-only actions without user text:

```bash
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/journal?limit=20"
```

## Example: structured planning with two milestones

Use the `prd-driven` configuration. Its pinned workflow uses `milestone_groups`, declares roles
`prd`, `contract` and `validation-note`, keeps `consumerChangePolicy: "revalidate"`, and requires
the PRD before the task `plan` edge and unit `submit-plan` edge can fire.

Before proposing work, ask the owner about goals, constraints, assumptions, tradeoffs and open
questions. Do not propose milestones until those answers or an explicit delegation exist. Record
the agreed decisions, rationale and unresolved questions in a Markdown PRD stored as an ordinary
KFactory document (`role: "prd"`, `mediaType: "text/markdown"`). Create the task with a detailed
first milestone and an outline second milestone, plus branching units that join:

```bash
TASK=$(jq -n --arg cid "$CONFIG_ID" --arg rid "$CONFIG_REVISION_ID" \
  '{configurationId: $cid, configurationRevisionId: $rid,
    prompt: "Plan and build the private export feature.",
    milestones: [
      {id: "foundation", plan: "Design the export API and persistence.",
       exitCriteria: "Contract accepted and units A/B/C complete."},
      {id: "proof", outline: true}
    ],
    units: [
      {id: "A", milestoneId: "foundation", description: "Define and document the export contract.",
       checklist: [{id: "draft-contract", label: "Draft the contract document"}]},
      {id: "B", milestoneId: "foundation", description: "Implement the export endpoint.",
       conditions: [{condition: "builtin:work_item_state", workItemId: "A", state: "done"}]},
      {id: "C", milestoneId: "foundation", description: "Implement the export client.",
       conditions: [{condition: "builtin:work_item_state", workItemId: "A", state: "done"}]},
      {id: "D", milestoneId: "proof", description: "Verify both branches together.",
       conditions: [
         {condition: "builtin:work_item_state", workItemId: "B", state: "done"},
         {condition: "builtin:work_item_state", workItemId: "C", state: "done"}
       ]}
    ]}' \
  | api -X POST \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-structured-task" \
    -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks")
TASK_ID=$(jq -r .id <<<"$TASK")
```

Record the Markdown PRD as an ordinary file. Later edits create immutable revisions; old revisions
remain readable through `GET .../documents/{documentId}/revisions/{revisionId}`:

```bash
PRD=$(jq -n '{name: "prd.md", role: "prd", mediaType: "text/markdown",
  content: "# Export PRD\n\n## Decisions\n- Export runs asynchronously.\n\n## Rationale\n- Keeps request latency bounded.\n\n## Open questions\n- Who owns retention cleanup?\n"}' \
  | api -X POST \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-export-prd" \
    -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents")
PRD_ID=$(jq -r .id <<<"$PRD")
```

Read readiness and the graph to explain what can proceed together:

```bash
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID" | jq '{milestones, graph}'
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/transitions" \
  | jq '{readyUnits, task: {state: .task.state, readyTransitions: .task.readyTransitions}, units: [.units[] | {target, state, graphReady, readyTransitions, waitingReasons}]}'
```

The graph shows `roots: ["A"]`, `children: {A: ["B", "C"], B: ["D"], C: ["D"], D: []}`, and
`joins: ["D"]`. Unit A is ready and can start after the PRD exists. After A completes, B and C have
their only prerequisite satisfied and can proceed independently in parallel; D is a join that waits
for both B and C. Milestone membership does not create a scheduling edge. The outline `proof`
milestone has no plan or exit criteria yet; detail it only when the owner confirms it. To detail it,
preview the edit at the current task version, then apply the same full replacements:

```bash
jq -n --argjson v "$(api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID" | jq .version)" \
  '{expectedVersion: $v,
    milestones: [
      {id: "foundation", plan: "Design the export API and persistence.",
       exitCriteria: "Contract accepted and units A/B/C complete."},
      {id: "proof", plan: "Validate both branches together against the contract.",
       exitCriteria: "Join D complete with a validation note."}
    ]}' \
| api -X POST -H "Content-Type: application/json" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/preview"
```

If the preview matches the owner's confirmation, repeat that body with `PATCH` and a fresh
`Idempotency-Key`. An edit saved after a stale version must be refreshed with `GET` and re-previewed,
never overwritten. Notice that `milestones` is a full replacement: keep unchanged milestones in
the array.

## Example: maximum-safe-parallel evidence and joins

Use the `maximum-safe-parallel` configuration. Its pinned workflow uses `parallel_branches`,
declares `contract` and `validation-note` roles, requires an accepted contract publication for
`start-consumer` and task `activate`, and has a `manual:assertion` condition `deployment-asserted`
plus `producer-complete` (evaluated from the target unit's declared prerequisites) before
`start-validation`. `consumerChangePolicy` is `revalidate`.

Create a task with a producer unit `P`, independent consumer units `B` and `C`, and join `D`
depending on both consumers:

```bash
TASK=$(jq -n --arg cid "$CONFIG_ID" --arg rid "$CONFIG_REVISION_ID" \
  '{configurationId: $cid, configurationRevisionId: $rid,
    prompt: "Deliver the shared API change in parallel from one accepted contract.",
    units: [
      {id: "P", description: "Produce the contract and implementation plan."},
      {id: "B", description: "Consume the contract on the service branch."},
      {id: "C", description: "Consume the contract on the client branch."},
      {id: "D", description: "Join both consumer branches.",
       conditions: [
         {condition: "builtin:work_item_state", workItemId: "B", state: "done"},
         {condition: "builtin:work_item_state", workItemId: "C", state: "done"}
       ]}
    ]}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-parallel-task" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks")
TASK_ID=$(jq -r .id <<<"$TASK")
```

Create the contract document, publish an artifact publication for its exact revision, and let the
owner explicitly accept that publication. Acceptance is agreement only; it is not implementation,
deployment or validation:

```bash
CONTRACT=$(jq -n '{name: "contracts/export.md", role: "contract", mediaType: "text/markdown",
  content: "# Export contract\n\nrevision: 1\n\n- Async job submission\n- Poll status endpoint\n"}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: create-export-contract" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents")
CONTRACT_ID=$(jq -r .id <<<"$CONTRACT")
CONTRACT_REVISION_ID=$(jq -r .currentRevision.id <<<"$CONTRACT")
PUBLICATION=$(jq -n --arg rev "$CONTRACT_REVISION_ID" \
  '{producerUnitId: "P", documentRevisionId: $rev}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: publish-export-contract-v1" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/artifacts")
PUBLICATION_ID=$(jq -r .id <<<"$PUBLICATION")
jq -n '{expectedVersion: 0}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: accept-export-contract-v1" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/artifacts/$PUBLICATION_ID/accept"
```

Consumers pin the exact accepted publication, and after task `activate` both consumers can enter
implementation while the producer is still unfinished:

```bash
jq -n --argjson v 1 '{target: {kind: "task"}, transitionId: "activate", expectedVersion: $v}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: activate-parallel-task" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/transitions"
jq -n '{consumerUnitId: "B", expectedConsumptionVersion: 0}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: pin-contract-b-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/artifacts/$PUBLICATION_ID/consumers"
jq -n '{consumerUnitId: "C", expectedConsumptionVersion: 0}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: pin-contract-c-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/artifacts/$PUBLICATION_ID/consumers"
# Then advance B and C with start-consumer using each current task/unit version.
```

Record explicit manual assertions for both consumers' simulated deployment, bound to the currently
accepted publication, then observe a committed withdrawal and re-assertion (with the sequence
above, task version `4` is current after `activate` and both `start-consumer` transitions;
otherwise read the current task version first):

```bash
jq -n --argjson v 4 --arg pub "$PUBLICATION_ID" \
  '{target: {kind: "unit", unitId: "B"}, conditionId: "deployment-asserted",
    asserted: true, expectedVersion: $v, expectedAssertionVersion: 0,
    simulation: {contractPublicationId: $pub, environment: "staging-sim", build: "build-1"}}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: assert-b-deployment-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/assertions"
jq -n --argjson v 4 --arg pub "$PUBLICATION_ID" \
  '{target: {kind: "unit", unitId: "C"}, conditionId: "deployment-asserted",
    asserted: true, expectedVersion: $v, expectedAssertionVersion: 0,
    simulation: {contractPublicationId: $pub, environment: "staging-sim", build: "build-1"}}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: assert-c-deployment-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/assertions"
jq -n --argjson v 4 \
  '{target: {kind: "unit", unitId: "B"}, conditionId: "deployment-asserted",
    asserted: false, expectedVersion: $v, expectedAssertionVersion: 1}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: withdraw-b-deployment-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/assertions"
jq -n --argjson v 4 --arg pub "$PUBLICATION_ID" \
  '{target: {kind: "unit", unitId: "B"}, conditionId: "deployment-asserted",
    asserted: true, expectedVersion: $v, expectedAssertionVersion: 2,
    simulation: {contractPublicationId: $pub, environment: "staging-sim", build: "build-1"}}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: reassert-b-deployment-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/assertions"
```

Withdrawing B's assertion makes `deployment-asserted` unsatisfied (the readiness reason is
`manual_assertion_withdrawn`) and blocks its validation edge. Re-asserting B with
`expectedAssertionVersion: 2` restores a live assertion bound to revision 1 so both consumers
again have active assertions before the contract changes; the withdrawal receipt remains in
history. If a consumer is left withdrawn, its condition reports `manual_assertion_withdrawn`
instead of `simulation_contract_superseded` after the contract changes. Read
`GET /tasks/$TASK_ID/transitions` to see `assertions`, `drift`, `waitingReasons` and which edges
are actually ready; messages, checklists, acceptance and handoffs are never substitutes for this
evidence.

When the contract changes, revise the contract document (new immutable revision), publish a new
artifact publication for it, and accept the new publication. Both consumers' active assertions
bound to the old publication become stale (`simulation_contract_superseded`) and both show
`consumer_revalidation_required` drift. Acknowledge alone is not enough for `revalidate`: each
consumer must repin to the new publication, then record a new assertion bound to the new accepted
publication with the current assertion version:

```bash
CONTRACT_V2=$(jq -n --argjson v "$(api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents/$CONTRACT_ID" | jq .version)" \
  '{expectedVersion: $v, content: "# Export contract\n\nrevision: 2\n\n- Add idempotency key to job submission\n"}' \
  | api -X PATCH -H "Content-Type: application/json" \
    -H "Idempotency-Key: revise-export-contract-v2" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents/$CONTRACT_ID")
CONTRACT_REVISION_V2=$(jq -r .currentRevision.id <<<"$CONTRACT_V2")
```

Publish and accept revision 2 from `P`, then pin `B` and `C` to the new publication with
`POST .../artifacts/{publicationId}/consumers` using `expectedConsumptionVersion: 1`, record new
assertions with `expectedAssertionVersion` from the latest assertion, and read readiness again.
After both consumers enter validating, create a `validation-note` document with role
`validation-note` before firing their `complete` transitions; the pinned `complete` edge requires
`validation-note-present`:

```bash
jq -n '{name: "validation-note.md", role: "validation-note", mediaType: "text/markdown",
  content: "# Validation note\n\nConsumers validated against contract revision 2.\n"}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: create-validation-note-v1" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents"
```

After B and C complete, D's join becomes graph-ready only when both are done; then D can start,
record its own simulation assertion bound to the currently accepted publication, advance through
`start-validation`, ensure a validation note covers D's validation, and complete. Re-reading
transitions after each write shows the server's actual readiness instead of guessing from
positions or messages.

## Resume from a pinned handoff, compare revisions and answer a question

A fresh independent session needs no prior chat. It can read the task, pinned configuration
revision, task/document/handoff revisions, discovery metadata, open questions and journal from the
API. Publish an immutable handoff for the producer (or any unit) with its output publication
references:

```bash
HANDOFF=$(jq -n --arg pub "$PUBLICATION_ID" \
  '{unitId: "P", expectedVersion: 0, kind: "intermediate",
    summary: "Contract revision 1 published for consumers.",
    notes: "Decision: consumers pin v1. Limitation: deployment is simulated only.",
    outputPublicationIds: [$pub],
    implementationRefs: [{kind: "ref", value: "planning-only"}]}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: publish-p-handoff-v1" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/handoffs")
HANDOFF_ID=$(jq -r .id <<<"$HANDOFF")
HANDOFF_REVISION_ID=$(jq -r .currentRevision.id <<<"$HANDOFF")
```

Post a targeted question linked to the exact contract revision being discussed; a fresh session can
list open questions, read the body, fetch the linked revision, compare it with the current revision
and reply in the same thread. Posting messages is a write: do it only when the owner asked to
communicate the question, reply or material update.

```bash
QUESTION=$(jq -n --arg rev "$CONTRACT_REVISION_ID" \
  '{kind: "question", body: "Does contract revision 1 require the idempotency key?",
    sourceUnitId: "B", targetUnitId: "C", documentRevisionId: $rev}' \
  | api -X POST -H "Content-Type: application/json" \
    -H "Idempotency-Key: question-contract-v1" -d @- \
    "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/messages")
QUESTION_ID=$(jq -r .id <<<"$QUESTION")
```

Fresh-session read sequence:

```bash
# Pinned configuration revision (prompt, skills, workflow) and task state
api "$KFACTORY_BASE_URL/api/kfactory/configurations/$CONFIG_ID/revisions/$CONFIG_REVISION_ID"
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID"
# On-demand discovery metadata for a unit, then exact handoff/revision text only when needed
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/units/D/discovery"
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/handoffs/$HANDOFF_ID"
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/handoffs/$HANDOFF_ID/revisions/$HANDOFF_REVISION_ID"
# Compare older and current document revisions without prior chat
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents/$CONTRACT_ID/revisions/$CONTRACT_REVISION_ID"
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/documents/$CONTRACT_ID/revisions/$CONTRACT_REVISION_V2"
# Open questions, their private bodies, then a reply in the same thread
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/messages?openQuestions=true"
api "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/messages/$QUESTION_ID"
jq -n --arg qid "$QUESTION_ID" --arg rev "$CONTRACT_REVISION_V2" \
  '{kind: "reply", body: "No. Revision 2 adds the idempotency key; consumer pins must move to it.",
    replyToMessageId: $qid, sourceUnitId: "C", targetUnitId: "B", documentRevisionId: $rev}' \
| api -X POST -H "Content-Type: application/json" \
  -H "Idempotency-Key: reply-contract-v2" -d @- \
  "$KFACTORY_BASE_URL/api/kfactory/tasks/$TASK_ID/messages"
```

To explain a changed contract to a fresh session, fetch the older and current document revision,
read the exact accepted publication and consumer pins/drift (`GET /artifacts/{publicationId}` and
`GET /artifacts/{publicationId}/consumers?affected=true`), publish a new handoff revision with
`expectedVersion: 1` when the handoff content changes, and post a targeted `update` message with
the exact revision attribution if the owner asked for a material update. Discovery returns
metadata only; fetch full handoff/document text from exact revision routes on demand.

## Checklist, journal and conflict recovery

- Checklist edits use task `PATCH` with the full `units` array preserving stable unit IDs,
  `expectedVersion` from the current task read, and `checklist` items with stable IDs. Preview the
  replacement first; the prior machine state and completion attribution for remaining `done: true`
  items are preserved. Checklist items never gate transitions.
- Journal reads (`GET /tasks/{taskId}/journal?limit=20&cursor=...`) are workspace-scoped cursor reads
  showing actor, action, target, task/revision/document/message attribution and timestamps only;
  prompts, document text, message bodies, keys and credentials are never recorded. Previews,
  rejected requests, stale edits and idempotent replays append no journal entries. Use
  `GET /tasks/{taskId}/revisions/{revisionId}` to compare older and current task text.
- Stale writes and previews return `409 stale_version` (or `stale_unit_version`,
  `stale_assertion_version`, `stale_acceptance`). Refresh the current record with `GET`, re-read
  transitions, run `POST .../preview` again and present the freshly previewed change before
  applying. Never retry with a guessed version or overwrite the newer state.
- Every write needs `Idempotency-Key`. Replaying the same key with the same normalized body returns
  the original response without a second write. Reusing a key with a different payload returns
  `409 idempotency_conflict`: read the current state and use a new key for a genuinely new change.
- If `can_access_factory` is revoked, organization membership is lost, organization SSO policy
  refuses the credential, the selected workspace does not match the credential binding, or KFactory
  is unavailable, a still-authenticated credential returns empty `404` or `503`; foreign,
  cross-workspace and legacy-unowned resources remain hidden. Revoking or rotating a credential
  through admin actions also invalidates its sessions, blocked/deleted accounts are refused by
  shared authentication with JSON `401`/`403`, and old credentials may therefore receive the shared
  auth JSON response instead. Stop and ask the owner to restore access/sign in or correct the
  workspace scope. Do not retry with another credential, probe other IDs or reveal whether a
  foreign resource exists.

A complete planning turn reports what was read or changed with IDs/versions, what the server says
can proceed now and what is waiting or blocked, the open questions for the owner, and whether
anything was only previewed. It never claims delivery, deployment or execution from saved planning
records.
