---
name: kfactory-planning
description: Plan with local AI against KFactory's Personal and organization API - clarify tradeoffs, preview and apply pinned tasks, documents, milestones, dependencies, assertions, handoffs, messages, checklist and journal without executing delivery work.
version: 2
---

# KFactory local planning skill

Skill version: `kfactory-planning@2`. Record this version, the active workspace scope and the task's
pinned configuration revision in planning notes and handoffs.

Use this skill to work in one KFactory workspace at a time through the workspace-scoped
`/api/kfactory` HTTP API from a local AI session. KFactory planning records intent, agreements,
dependencies and owner assertions. It does not execute repository work, deploy code, merge pull
requests or approve delivery. Server-side validation and permissions always win; follow the
selected configuration revision's orchestrator prompt and workflow rules when they are stricter
than this skill.

## Account, workspace and credential rules

- Base URL comes from the owner (Production is `https://app.kilo.ai`; local testing may use a
  localhost origin supplied by the owner). Never write credentials into prompts, task text,
  documents, configs, files, chat, logs or repository content.
- Authenticate with a supported human credential: a device-session bearer token supplied through
  local secret storage or the environment, or an existing signed-in browser session. Never ask the
  owner to paste a token, refresh token, cookie or API key into chat.
- One `can_access_factory` grant covers the signed-in user's Personal workspace and every
  organization where they are an active member. A grant never adds organization membership or
  platform admin access.
- Select the workspace explicitly and record it before any save: omit
  `X-KiloCode-OrganizationId` for the Personal workspace (`user:<caller id>`), or send the
  canonical lowercase organization UUID in `X-KiloCode-OrganizationId` for an organization
  workspace (`org:<organization id>`). Send that same header on every call in the scope,
  including list paging cursors, downloads, resume reads and idempotent retries. Never mix
  workspaces inside one task, document, handoff or workflow; switch explicitly and expect
  references from another workspace to be `404 not_found`.
- Workspace ownership comes only from the authenticated request scope and the acting user comes
  only from authentication. Never send owner, actor or user IDs or an organization ID in paths
  or bodies; a malformed, duplicated, mismatched or foreign scope selection returns the same
  non-disclosing `404` and never falls back to Personal. Never probe another workspace's UUIDs.
- Cloud Agent profile binding and publication exist only in the Personal workspace;
  organization-scope requests return `409 profile_personal_only` and expose no binding metadata.
- On an authentication or scope error, ask the owner to sign in again, confirm the intended
  workspace or configure their local secret storage. Do not retry with alternate credentials or
  shell history secrets.

## Start a session from pinned state

1. Load the selected configuration revision with
   `GET /api/kfactory/configurations/{configurationId}/revisions/{configurationRevisionId}`.
   Use that exact revision's `prompt`, sorted `skills` and `workflow` defaults. For an existing
   task, never follow the configuration's `currentRevisionId` instead: the task is pinned to its
   `configurationRevisionId` and `machineVersion`. Repin exists only when the owner explicitly
   directs it.
2. Read the task with `GET /api/kfactory/tasks/{taskId}`. It returns the prompt, pinned
   configuration and machine version, task state and version, immutable revision index,
   milestones, units (with `state`, `version`, `checklist`, `conditions`), and the derived
   `graph` (`roots`, `children`, `prerequisites`, `joins`, `ready`, `waiting`).
3. Read live readiness with `GET /api/kfactory/tasks/{taskId}/transitions` before proposing or
   advancing anything. It evaluates conditions, dependencies, consumer drift and assertions
   without writing. The response has top-level `taskId`, `version`, `currentRevisionId`,
   `configurationId`, `configurationRevisionId`, `consumerChangePolicy`, `readyUnits`, a `task`
   entry and a `units` array. The `task` entry and each `units[]` entry contain `target`, `state`,
   `machineVersion`, `version`, `terminal`, `graphReady`, `dependencyWaitingReasons`,
   `pendingEdges`, `readyTransitions`, `commandEdges`, `waitingReasons`, `evidence`, `assertions`
   and `drift`. Read those nested fields; the task's pinned `taskMachineVersion` comes from
   `GET /api/kfactory/tasks/{taskId}` (and task revision reads), not from the readiness response.
4. Reopen supporting context only as needed: documents/revisions, handoffs/discovery, messages,
   publications/consumptions and journal pages. Do not assume prior chat exists; the persisted
   API state is the source of truth.

## Workflow selection: use the pinned workflow, not one template

Read `workflow.decompositionStrategy`, `documentRoles`, condition implementations and
`consumerChangePolicy` from the pinned configuration revision, and apply the matching rules.

### Quick-fix (`decompositionStrategy: "single_unit"`)

- For simple work, accept a short prompt and one direct unit. Do not create a PRD, milestone
  group, synthetic milestone, extra units or planning documents unless the owner asks.
- Ask clarifying questions in chat when the request is ambiguous. A clarification-only turn
  creates no task, revision, unit, document, message, checklist change or assertion. No write
  endpoints are called until the owner confirms the direction.
- After the owner confirms, create the task (or update it) with the prompt and one unit.
  Preview before editing an existing task. Use the workflow's direct unit transitions only.
- Example rule set: `docs/kfactory-configurations-api.md#quick-fix-example`.

### Structured planning (`decompositionStrategy: "milestone_groups"`)

- Before proposing work, ask about goals, constraints, assumptions, tradeoffs and unresolved
  questions. Do not propose milestones until the owner has answered or explicitly delegated a
  decision.
- Record accepted decisions, rationale and unresolved questions in a Markdown PRD stored as an
  ordinary KFactory document (`name` such as `prd.md`, `role: "prd"`, `mediaType:
  "text/markdown"`). Update it by creating a new immutable document revision; never rewrite old
  revisions. A saved PRD is planning content, not delivery evidence.
- Propose milestones using the pinned `milestone_groups` rules. Give the current/next milestone
  a plan and concrete exit criteria (`plan`, `exitCriteria`, `outline: false`). Mark later
  milestones as outlines (`outline: true`, omitting detail) until their detail is validated.
  Milestone membership is not a scheduling edge.
- Split independent units inside milestones. Express ordering only through
  `builtin:work_item_state` conditions on a prerequisite unit's state (for example `done`).
  Identify branches and joins: independent branches proceed together once their prerequisite
  state is met; a join with two or more prerequisites waits for all of them. Never impose a flat
  queue or infer order from text or positions.
- Preview edits before applying them. Present the proposed milestones, units, branches, joins
  and unknowns to the owner and wait for confirmation before saving.
- Example rule set: `docs/kfactory-configurations-api.md#prd-driven-example`.

### Maximum-safe-parallel (`decompositionStrategy: "parallel_branches"`)

- The shared contract is a versioned document with role `contract` (for example
  `contracts/contract.md`). Publish an artifact publication for an exact document revision from
  a producer unit, then let the owner explicitly accept that publication. Acceptance records
  agreement; it is not implementation, deployment or validation.
- Once a contract publication is accepted, independent consumer units may enter implementation
  in parallel while the producer is still unfinished. Consumers pin the exact accepted
  publication through consumption receipts.
- Validation requires the owner's manual `deployment-asserted` assertion bound to a simulation
  (`contractPublicationId`, `environment`, `build`) plus `producer-complete`, which checks the
  declared prerequisite unit states and is vacuously satisfied when a target unit declares none.
  Completion requires the `validation-note` document role. Read the actual transition condition
  list instead of assuming these IDs.
- Revising the contract document, publishing a newer artifact revision and accepting it
  invalidates consumer simulation assertions bound to the older publication (the condition
  reports `simulation_contract_superseded`). Affected consumers also show `drift` per
  `consumerChangePolicy`; follow its required action (for example `revalidate` requires
  repinning to the new publication, and acknowledgment alone is not enough), then bind new
  assertions to the current accepted publication.
- An explicit withdrawal (`asserted: false`, no `simulation`) appends a withdrawal receipt and
  makes the condition unsatisfied until a new assertion is recorded. A committed withdrawal
  prevents an edge from firing.
- Example rule set: `docs/kfactory-configurations-api.md#maximum-safe-parallel-example`.

## Confirm, preview and apply

- Treat any turn where you only ask clarifying questions as read-only: no write endpoints, no
  saved drafts, no profile publication. No write endpoint is allowed on a clarification-only
  turn even when the workspace already exists.
- Present a concise proposal and ask for confirmation before creating or changing task text,
  documents, checklist, assertions, transitions, messages, handoffs or profile content.
- For task edits, call `POST /api/kfactory/tasks/{taskId}/preview` with the exact edit body and
  `expectedVersion`; it returns the planned changes and graph without writing. Show the owner
  what will change, then apply with `PATCH /api/kfactory/tasks/{taskId}` after confirmation.
- Saving a configuration never binds or publishes a Cloud profile. Binding/publishing profile
  content is a separate explicit action and requires confirmation. Never publish profile
  content from a local planning session unless the owner asks and confirms.
- Saving revisions, checklist items, messages, handoffs or completed runs never authorizes
  delivery, deployment or execution.

## API mechanics and safety

All routes share `/api/kfactory`, return private no-store responses and require supported
personal auth plus current permission. Every write requires an `Idempotency-Key` header.

- Retry the same intended write with the same key and identical body. A `409
  idempotency_conflict` means that key was used for a different payload: read the current state
  and use a new key for a genuinely new change. Never mutate a body under an old key.
- Version guards: task edits use `expectedVersion`; unit transitions also use
  `expectedUnitVersion`; assertions use `expectedVersion` and `expectedAssertionVersion`;
  document revisions and handoffs use `expectedVersion`; acceptance uses `expectedVersion`;
  consumption pins and acknowledgments use the matching consumption version.
- On `409 stale_version`, `stale_unit_version`, `stale_assertion_version`,
  `stale_acceptance` or equivalent: refresh the current record/revision, re-read readiness,
  re-preview and tell the owner what changed. Never blindly overwrite or reuse the stale
  version.
- Preview (`POST .../preview`) and all GET reads never write, fire transitions or launch work.
- On empty `404` or `503` admission refusals (KFactory off, permission revoked, organization SSO
  refusal, owner mismatch or storage unavailable), stop. A credential invalidated by admin
  revocation/rotation, or a blocked/deleted account, gets the shared auth JSON `401`/`403`
  response instead. Do not retry with another credential, probe other IDs or claim access. Ask the
  owner to check access/sign-in.
- Keep private task/document/handoff text out of logs and shell history where possible; include
  only the minimum needed in replies.

## API quick reference

Configuration and pinned revision:

- `POST /api/kfactory/configurations` (`Idempotency-Key`; optional `{ workflow }`).
- `PATCH /api/kfactory/configurations/{configurationId}` (`Idempotency-Key`;
  `{ expectedVersion, prompt?, skills?, workflow? }`).
- `GET /api/kfactory/configurations/{configurationId}/revisions/{revisionId}` returns
  `{ id, configurationId, version, prompt, skills: [{ name, text }], workflow }`.
- `POST /api/kfactory/configurations/{configurationId}/publish` is explicit and separate from
  saving; confirm first. Do not call it as part of planning unless asked.

Tasks and edits:

- `POST /api/kfactory/tasks` (`Idempotency-Key`): `{ configurationId,
  configurationRevisionId, prompt, machineVersion?, milestones?, units? }`.
- `GET /api/kfactory/tasks/{taskId}`; `GET /api/kfactory/tasks/{taskId}/revisions/{revisionId}`;
  `GET /api/kfactory/tasks/{taskId}/journal?cursor=&limit=`.
- `POST /api/kfactory/tasks/{taskId}/preview`: `{ expectedVersion, prompt?, configurationId?,
  configurationRevisionId?, machineVersion?, milestones?, units? }`.
- `PATCH /api/kfactory/tasks/{taskId}` (`Idempotency-Key`): same edit fields with
  `expectedVersion`. `milestones`/`units` replace the collection when present; keep stable IDs.
- Unit shape: `{ id, milestoneId?, description, machineVersion?, checklist?, conditions? }`.
  Checklist item: `{ id, label, done? }`. Condition: `{ condition:
  "builtin:work_item_state", workItemId, state }`. Milestone: `{ id, plan?, exitCriteria?,
  outline? }`.

Documents and revisions:

- `POST /api/kfactory/tasks/{taskId}/documents` (`Idempotency-Key`): `{ name, role?,
  mediaType?, unitId?, content }` (content is text for Markdown/JSON/plain media).
- `GET .../documents` and `GET .../documents/{documentId}`; exact revision text at
  `GET .../documents/{documentId}/revisions/{revisionId}` or `/download`.
- `PATCH .../documents/{documentId}` (`Idempotency-Key`): `{ expectedVersion, content,
  mediaType?, role? }` creates the next immutable revision. `content` is required; `role` is
  optional and nullable; `name` and scope are immutable and rejected by the strict schema. Do
  not retire documents unless the owner asks.

Artifacts, consumption and handoffs:

- `POST .../artifacts` (`Idempotency-Key`): `{ producerUnitId, documentRevisionId }`.
  `POST .../artifacts/{publicationId}/accept` (`Idempotency-Key`): `{ expectedVersion }`.
  `POST .../artifacts/{publicationId}/withdraw` (`Idempotency-Key`): `{ expectedVersion }`.
- `GET .../artifacts/{publicationId}/consumers?affected=true` shows
  `policy`, `affectedCount` and each consumer's `relation`, `requiredAction`, `acknowledged`,
  `consumption`, `pinned` and `target`.
- `POST .../artifacts/{publicationId}/consumers` (`Idempotency-Key`): `{ consumerUnitId,
  expectedConsumptionVersion }` pins an exact publication for a consumer.
- `POST .../consumptions/{consumptionId}/acknowledge` (`Idempotency-Key`): `{ publicationId,
  expectedConsumptionVersion }`.
- `POST .../handoffs` (`Idempotency-Key`): `{ unitId, expectedVersion, kind: "intermediate" |
  "attempt" | "final", summary, notes, outputPublicationIds?, implementationRefs? }`.
  `GET .../handoffs?unitId=` lists metadata; `GET .../handoffs/{handoffId}` reads the current
  revision; `GET .../handoffs/{handoffId}/revisions/{revisionId}` reads any exact revision.
- `GET .../units/{unitId}/discovery` returns metadata only: this unit's latest handoff summary,
  prior/current handoff revision metadata, direct prerequisite handoffs/outputs and all unit
  result metadata. Fetch document/handoff text on demand from exact revision routes.

Messages:

- `POST .../messages` (`Idempotency-Key`): `{ kind: "question" | "reply" | "update" | "blocker"
  | "result", body, sourceUnitId?, targetUnitId?, replyToMessageId?, documentRevisionId? }`.
  Questions start a thread; replies inherit the thread from `replyToMessageId` and are forbidden
  on other kinds; updates are task-wide unless targeted. Messages are informational only: they
  never change task, unit, checklist, document, assertion or publication state.
- `GET .../messages?openQuestions=true&cursor=&limit=` lists summaries without bodies; `GET
  .../messages/{messageId}` reads the body. Link the exact `documentRevisionId` you are asking
  about or explaining.

Assertions and transitions:

- `POST .../assertions` (`Idempotency-Key`): `{ target: { kind: "task" } | { kind: "unit",
  unitId }, conditionId, asserted, expectedVersion, expectedAssertionVersion, simulation? }`.
  `simulation` requires `{ contractPublicationId, environment, build }` and only for
  `asserted: true`; the publication must be the current accepted publication for its role.
  Withdraw with `asserted: false` and no simulation.
- `POST .../transitions` (`Idempotency-Key`): `{ target, transitionId?, expectedVersion,
  expectedUnitVersion }`. `expectedUnitVersion` is required for unit targets and must be omitted
  for task targets (the strict schema rejects it on task targets). Omit `transitionId` for the
  highest-priority ready conditional edge. A `fired: false` response reports
  `waiting`/`blocked`/`requires_command`/`terminal` and changes nothing.

## Resume, reconciliation and evidence

- A fresh session can continue from persisted state alone: read the pinned config revision, task
  and revision index, transitions readiness, discovery, open questions, documents and handoffs.
  Compare an older revision with the current one by fetching both exact revision routes.
- To answer a question or explain a changed contract without prior chat: read the open question
  and its linked document revision, read the current revision and publication/acceptance state,
  reply in the same thread with exact revision/publication references, and post a targeted
  material update only when the owner asked you to communicate it. Do not invent decisions.
- Discover relevant handoffs, outputs and files on demand through discovery and exact revision
  reads; do not inline or dump everything.
- Agreement, checklist completion, messages and handoff summaries are not deployment or
  delivery proof. Only current server-evaluated readiness evidence (accepted publication,
  current assertion, satisfied state conditions, reconciled consumption pins) supports what can
  proceed next. Report `waitingReasons` and `drift` honestly.
- On resume, report: pinned configuration revision and workflow name/version, task version and
  state, relevant unit IDs/states/versions, branching and join status, open questions, unresolved
  drift or superseded simulations, and the next confirmed action.

## Completion of a planning turn

End without claiming execution. Summarize:

1. What was read or changed (with IDs and versions).
2. What the server says can proceed now, and what is waiting or blocked and why.
3. Open questions or decisions needed from the owner.
4. Whether anything was applied or only previewed, and that no delivery, deployment or profile
   publication was performed.
