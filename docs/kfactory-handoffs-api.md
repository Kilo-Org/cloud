# KFactory artifacts, handoffs and context API

Workspace-scoped API for publishing revisioned outputs, recording explicit workspace-owner
acceptance, tracking consumer pins, acknowledgments and drift, publishing revisioned unit handoffs,
reading same-task discovery, and linking non-scheduling context. Routes live under the KFactory
namespace in `apps/web/src/app/api/kfactory`. Document revision bytes referenced by drift pointers
use `/api/kfactory/tasks/{taskId}/documents/{documentId}/revisions/{revisionId}` and its `/download`
suffix; organization-scope downloads must send the same `X-KiloCode-OrganizationId` header as the
read that produced the link.

This API reuses the shared human credential admission, explicit workspace scope, private Blob
content boundary, PostgreSQL journal and `can_access_factory` grant without adding an environment
variable or secret.

## Admission, idempotency and limits

Every request rechecks the enabled switch, a human credential (browser session or verified active
device-session bearer), the active unblocked account's current `can_access_factory` grant, any
signed organization binding and live organization membership when `X-KiloCode-OrganizationId`
selects an organization, and the workspace/task scope. There is no author-supplied identity: the
workspace owner comes from admission only (Personal without the header, organization with its
explicit canonical UUID header) and the acting user stays separate for authorship, acceptance,
consumption and journal attribution. Missing, duplicated, malformed, mismatched or foreign scope
selection and unknown or foreign resources return the same `404 not_found` and never fall back to
Personal.

Write requests (`POST`) require the browser-origin/content-type refusal check (browser
credentials must be same-origin and send `application/json`, otherwise `403 cross_origin_request`
or `415 unsupported_media_type`) and an `Idempotency-Key` header matching
`kfactoryIdempotencyKeySchema` (1-200 printable ASCII non-space
characters). Replays are isolated by workspace, authenticated actor and operation: replaying the
same key and payload in the same workspace/actor returns the stored response with `200` and does not
repeat rows or journal entries. Reusing a key with a different payload in that workspace/actor
returns `409 idempotency_conflict`; another workspace or actor does not see the record. All responses use `Cache-Control: private, no-store`; response bodies
never include Blob object keys, provider URLs, credentials or raw handoff summary/notes text
(only handoff reads return text).

| Resource | Limit |
|---|---|
| Request JSON body | Handoff/artifact writes up to 2 MiB; context-link writes up to 64 KiB; browser writes require `application/json` |
| List page size | `limit` 1-100, default 20 |
| Handoff summary/notes text | 1-100,000 UTF-8 characters without NUL, each stored in private Blob content |
| Handoff output references | At most 50 unique artifact publication IDs |
| Handoff implementation references | At most 20 `{ kind, value }` items; `value` 1-500 UTF-8 characters |

Errors are JSON `{ "error": "<code>" }` with `status`: `400 invalid_request`,
`400 invalid_cursor`, `400 invalid_idempotency_key`, `403 cross_origin_request`,
`404 not_found`, `409 idempotency_conflict`, `409 stale_version`, `409 stale_acceptance`,
`409 already_accepted`, `409 not_accepted`, `409 wrong_producer`, `409 unverified_attempt`,
`409 already_acknowledged`, `409 already_current`, `409 link_conflict`, `409 document_retired`,
`413 payload_too_large`, `415 unsupported_media_type`, `503 unavailable`. Lists paginate with
opaque cursor UUIDs (`cursor` query parameter and `nextCursor` in the response); an invalid,
unknown or out-of-filter cursor returns `400 invalid_cursor`.

## Artifacts (published outputs)

An artifact publication identifies a producer unit and an exact immutable document revision. It
is not another mutable copy of the document. The producer unit must exist in the current task
revision. Milestone-scoped documents cannot be published as artifacts (`400 invalid_request`).
For a unit-scoped document the producer must be that document's unit; once a task-scoped
document has a publication, every later publication of that document must use the same producer.
A different producer returns `409 wrong_producer`. Publishing a revision of a retired document
returns `409 document_retired`; existing publications, consumer pins and handoff output
references remain readable and retain exact history after retirement.

Each publication gets a per-document `version` starting at `1` and explicitly supersedes the
previous publication (`supersedesPublicationId`). Publishing never accepts the new publication and
never repins any consumer.

```http
POST /api/kfactory/tasks/{taskId}/artifacts
Idempotency-Key: <key>
Content-Type: application/json

{ "producerUnitId": "A", "documentRevisionId": "<exact-document-revision-uuid>" }
```

Returns the publication summary with `version`, `revision` (exact document revision metadata),
`supersedesPublicationId` and `acceptance` (`pending` with version `0` for a new publication).
`GET /api/kfactory/tasks/{taskId}/artifacts?producerUnitId=A&consumerUnitId=B&documentId=...&role=contract&limit=20&cursor=...`
lists publication summaries. `consumerUnitId` filters to publications currently pinned by that
unit. `GET /api/kfactory/tasks/{taskId}/artifacts/{publicationId}` returns the summary plus
`acceptanceHistory`, the append-only owner decision receipts.

### Owner acceptance and withdrawal

Acceptance is an explicit owner decision recorded against one exact publication and never moves
to a newer publication automatically. It is independent of publication, consumption,
implementation, deployment and validation.

```http
POST /api/kfactory/tasks/{taskId}/artifacts/{publicationId}/accept
Idempotency-Key: <key>
Content-Type: application/json

{ "expectedVersion": 0 }
```

`expectedVersion` is the current acceptance version (`0` when no decision exists). A mismatch
returns `409 stale_acceptance`; accepting an already accepted publication returns
`409 already_accepted`. The response is
`{ "publicationId", "acceptance": { "accepted", "status", "version", "decidedAt", "decidedBy" }, "receipt" }`.
`POST .../withdraw` uses the same body shape, requires the current acceptance to be accepted
(otherwise `409 not_accepted`), records a withdrawal receipt and updates `acceptance` to
`status: "withdrawn"`, `accepted: false`. Re-accepting after withdrawal is allowed with the
current version. Acceptance decisions are append-only receipts; earlier accept/withdraw history
is retained.

### Consumer pins, drift and acknowledgment

A consumer pin records that unit's explicit consumption of an exact publication revision. Each
pin is an append-only receipt with a per-consumer/document `version` starting at `1`. Recording a
pin for a newer publication is an explicit repin: it advances the version and leaves earlier
receipts readable. `expectedConsumptionVersion` must equal the current version (`0` before the
first pin) or the call returns `409 stale_version`. `attemptId` exists for forward compatibility;
M0 has no verified attempt records, so any non-null value returns `409 unverified_attempt` rather
than inventing an attempt identity.

```http
POST /api/kfactory/tasks/{taskId}/artifacts/{publicationId}/consumers
Idempotency-Key: <key>
Content-Type: application/json

{ "consumerUnitId": "B", "expectedConsumptionVersion": 0 }
```

The response is the consumption receipt (without raw document text). Exact revision bytes are
retrieved through the document revision read/download routes or from the `pinned`/`target`
pointers. `GET /api/kfactory/tasks/{taskId}/consumptions?consumerUnitId=B&documentId=...&publicationId=...&current=true&limit=20&cursor=...`
lists receipts with a computed `current` flag; omit `current` to list superseded history too.
`GET /api/kfactory/tasks/{taskId}/consumptions/{consumptionId}` returns one receipt with
`current`.

`GET /api/kfactory/tasks/{taskId}/artifacts/{publicationId}/consumers?affected=true` returns the
publication, the task's pinned `policy` (`consumerChangePolicy`) and the current pin per consumer
unit on the same document. Each entry carries `affected`, `relation` (`affected`, `current` or
`ahead`), `requiredAction` (`none`, `notify`, `acknowledge`, `revalidate` or `block`),
`acknowledged`, the matching `acknowledgment` receipt if any, the consumer's `consumption`
receipt and `pinned`/`target` pointers. A pointer contains
`{ publicationId, publicationVersion, documentId, documentRevisionId, documentRevisionVersion, revisionUrl, downloadUrl }`
for both revisions (`revisionUrl`/`downloadUrl` are relative KFactory document revision paths).
`affectedCount` counts all affected consumers before an `affected=true` filter.

A new publication affects consumers whose current pin is on an earlier publication of the same
document. The pinned workflow's consumer-change policy determines the action: `notify` only
notifies; `acknowledge` requires each affected consumer to acknowledge; `revalidate` requires
revalidation and acknowledgment never substitutes for it; `block` prevents progression until
reconciled. Publishing neither accepts the new revision nor repins consumers.

Acknowledgment is recorded explicitly against the consumer's current consumption receipt and a
newer publication of the same document:

```http
POST /api/kfactory/tasks/{taskId}/consumptions/{consumptionId}/acknowledge
Idempotency-Key: <key>
Content-Type: application/json

{ "publicationId": "<newer-publication-uuid>", "expectedConsumptionVersion": 1 }
```

The target publication must belong to the same document and have a higher publication version;
equal versions return `409 already_current`, older or different-document targets return
`400 invalid_request`, a stale/superseded pin or version returns `409 stale_version`, and a
duplicate acknowledgment for the same receipt and publication returns `409 already_acknowledged`.
Acknowledging a newer publication never changes the pin. Acknowledgment receipts are kept and
never carried forward: a further publication requires a new acknowledgment, and an explicit repin
starts from the newer pin.

## Handoffs

A unit has at most one handoff identity per task. Each publish creates an immutable revision with
an increasing per-handoff `version` starting at `1`; a later publish supersedes the previous
current revision while earlier revisions remain readable. `expectedVersion` is the current
handoff version (`0` for the first publish); mismatches return `409 stale_version`. Handoff
revisions carry `kind` (`intermediate`, `attempt` or `final`), `createdBy`/`createdAt` for the
admission actor and time (`producerUnitId` is the work unit, `createdBy` is the owner actor), a
required `summary` and `notes` stored only in private Blob content, immutable
`outputPublicationIds` referring to artifact publications produced by the same unit, and optional
bounded `implementationRefs`.
`attemptId` is rejected with `409 unverified_attempt` in M0 because no verified attempt identity
exists during planning.

```http
POST /api/kfactory/tasks/{taskId}/handoffs
Idempotency-Key: <key>
Content-Type: application/json

{
  "unitId": "A",
  "expectedVersion": 0,
  "kind": "intermediate",
  "summary": "Contract draft with open deployment question",
  "notes": "Decision: pin output v1. Limitation: deployment is unverified.",
  "outputPublicationIds": ["<artifact-publication-uuid>"],
  "implementationRefs": [{ "kind": "branch", "value": "sf/demo" }]
}
```

`implementationRefs` items must be `{ "kind": "branch" | "commit" | "pull_request" | "url" | "ref", "value": "..." }`;
values are rendered inertly and never fetched or interpreted. Output publication references from
a foreign task return `404 not_found`; references produced by another unit return
`409 wrong_producer`. Journal entries record only the handoff ID, task, action and revision
version; summary and notes text never enters PostgreSQL metadata or the journal. Blob staging
cleanup discards pending content when a write fails or a replay/conflict returns.

`GET /api/kfactory/tasks/{taskId}/handoffs?unitId=A&kind=final&limit=20&cursor=...` lists latest
handoff metadata summaries (no text). `GET /api/kfactory/tasks/{taskId}/handoffs/{handoffId}`
returns the current revision with full `summary`, `notes`, `outputs` (publication summaries) and
the `revisions` metadata index. `GET
/api/kfactory/tasks/{taskId}/handoffs/{handoffId}/revisions/{revisionId}` reads any exact earlier
or current revision with full text and output references on demand.

### Unit discovery

`GET /api/kfactory/tasks/{taskId}/units/{unitId}/discovery` returns metadata for a fresh
participant without inlining handoff or document text:

- `handoff`: the requested unit's latest handoff summary, or `null`.
- `revisions`: prior and current handoff revision metadata for that handoff, ascending version.
- `dependencies`: direct prerequisites from the current task revision's unit condition rows, each
  with the prerequisite's latest handoff summary and latest published outputs.
- `unitResults`: same-task unit result metadata for every current unit, with each unit's latest
  handoff summary and latest published output references.

Discovery never expands across tasks and does not evaluate transitions. Fetch full handoff text
through the handoff/revision routes and exact document bytes through document revision routes.

## Non-scheduling context links

`POST /api/kfactory/tasks/{taskId}/context-links` links a source unit to another unit in the same
task or to an exact published output. It is independent of prerequisite edges and scheduling:

```http
POST /api/kfactory/tasks/{taskId}/context-links
Idempotency-Key: <key>
Content-Type: application/json

{ "sourceUnitId": "A", "targetKind": "unit", "targetUnitId": "B" }
```

or

```http
{ "sourceUnitId": "A", "targetKind": "artifact", "targetPublicationId": "<publication-uuid>" }
```

Source and target units must exist in the current task revision, self unit links are rejected as
`invalid_request`, and artifact targets must belong to the owner/task (foreign references return
`404 not_found`). The link snapshots the target's exact `documentId` and
`documentRevisionId`. Reciprocal links (`A -> B` and `B -> A`) are allowed; an identical duplicate
returns `409 link_conflict`. Creating links never writes task condition rows, graph edges or
readiness state. `GET /api/kfactory/tasks/{taskId}/context-links` supports `sourceUnitId`,
`targetUnitId`, `targetPublicationId`, `targetKind`, `limit` and `cursor` filters and returns only
direct links (no recursive expansion); `GET .../context-links/{linkId}` rechecks owner and task
scope. Context links are immutable and append-only; there is no delete or update command in M0.

## Condition evaluator reads

Condition evaluation stays a level read: helpers return a boolean plus safe evidence and never
mutate state, fire transitions or interpret text as proof.

- `builtin:handoff_present` with `{ kind }`: use `readKFactoryHandoffPresence(db, { ownerId, taskId, unitId, kind })`
  in `apps/web/src/lib/kfactory/conditions.ts`, or read the unit's latest handoff kind through
  discovery/handoff metadata. It satisfies only when the unit's **current** handoff revision has
  the bound `kind`; evidence returns the handoff ID, revision ID/version and actual latest kind
  (presence never turns summary text into proof). A missing task/unit returns `null`.
- `builtin:artifact_accepted` with `{ role }`: use `readKFactoryArtifactAcceptance(db, { ownerId, taskId, role })`,
  or read publication acceptance records. It resolves publications whose exact document revision
  carries the bound role. Acceptance is per publication: the helper reports the newest publication
  for the role (`latestPublicationId`, `latestPublicationVersion`, `latestPublicationAccepted`) and
  the newest publication whose current acceptance decision is accepted
  (`acceptedPublicationId`, `acceptedPublicationVersion`, `acceptedDocumentRevisionId`,
  `acceptanceVersion`, `acceptedAt`). `satisfies` is true only when an accepted exact publication
  exists. Withdrawing acceptance removes it from satisfying evidence; publishing a newer pending
  candidate does not overwrite an earlier accepted revision, and evaluators that require an exact
  revision can compare `latestPublicationId` with `acceptedPublicationId`.

## Journal, retention and deferred validation

Accepted writes append metadata-only journal entries readable through the task journal API:
actions `publish_artifact`, `accept_artifact`, `withdraw_artifact`, `record_consumption`,
`acknowledge_consumption`, `publish_handoff`, `supersede_handoff` and `create_context_link` with
`target` IDs such as `artifact_publication:<id>`, `artifact_consumption:<id>`, `handoff:<id>` and
`context_link:<id>`. Journal rows and idempotency records never store handoff summary/notes text.
Publication revisions, acceptance receipts, consumption and acknowledgment receipts, handoff
revisions/outputs and context links are immutable and retained across later publications, repins
and document retirement. The hourly `/api/cron/reap-abandoned-kfactory-uploads` job reaps pending
or abandoned content versions and unpinned instruction uploads older than one hour in bounded
batches: up to 25 rows per call and up to 10 batches per kind within its 120-second work budget.
Ready content versions and ready or attempt-pinned instruction versions are retained until owner
erasure. Account deletion runs the `kfactory_data` deletion-queue step, which deletes owner Blob
objects and then invokes `factory.erase_owner_data` for both the workspace-prefixed and legacy bare
owner ids. Organization deletion drains `purge_kfactory_organization` outbox rows to erase only
that organization's workspace. See [KFactory operations](kfactory-operations.md) for the full
retention, legacy-data and rollback contract.
