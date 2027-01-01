# KFactory documents API

This contract is for planning agents and task consumers storing private versioned text documents
on KFactory tasks, milestones and work units through the workspace-scoped KFactory API. All routes share the `/api/kfactory` prefix and require a current `can_access_factory` grant on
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
and unavailable admission refusals are empty `404` or `503` responses. Browser-session document
writes additionally require the app-origin proof and `Content-Type: application/json`; device-session
bearer tokens are exempt from that browser-only check.

A document is a named private UTF-8 text or supported raster image file in task, milestone or unit
scope with immutable content revisions. Bodies live in KFactory private Blob through workspace-owned
`content_versions`; KFactory PostgreSQL stores owners, scope, logical names, roles, media types, current pointers,
retirement state, immutable revision references and metadata-only journal attribution. Logical
names are identifiers, never storage keys or filesystem instructions. Saving a document never
writes repository files, executes content, creates a fixed PRD schema or permits cross-task access.

## Data shapes

Document summary (returned by create, revise, retire and list; metadata only, no text):

```json
{
  "id": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "scope": "task",
  "unitId": null,
  "name": "docs/prd.md",
  "version": 2,
  "currentRevision": {
    "id": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
    "version": 2,
    "role": "prd",
    "mediaType": "text/markdown",
    "createdBy": "github-user-id",
    "createdAt": "2026-12-22T00:01:00.000Z"
  },
  "retiredAt": null,
  "createdAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:01:00.000Z"
}
```

Use `scope` to group files. A milestone summary has `"scope": "milestone"`, `"milestoneId": "M1"`
and `"unitId": null`. Task and unit summaries omit `milestoneId` and retain their existing `unitId`
(`null` for the task, the stable unit ID for a unit).

Document read (`GET /tasks/{taskId}/documents/{documentId}`) adds the full revision index and the
current revision text:

```json
{
  "id": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "scope": "task",
  "unitId": null,
  "name": "docs/prd.md",
  "version": 2,
  "currentRevision": {
    "id": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
    "version": 2,
    "role": "prd",
    "mediaType": "text/markdown",
    "createdBy": "github-user-id",
    "createdAt": "2026-12-22T00:01:00.000Z"
  },
  "retiredAt": null,
  "createdAt": "2026-12-22T00:00:00.000Z",
  "updatedAt": "2026-12-22T00:01:00.000Z",
  "revisions": [
    {
      "id": "1c9f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a09",
      "version": 1,
      "role": "prd",
      "mediaType": "text/markdown",
      "createdBy": "github-user-id",
      "createdAt": "2026-12-22T00:00:00.000Z"
    },
    {
      "id": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
      "version": 2,
      "role": "prd",
      "mediaType": "text/markdown",
      "createdBy": "github-user-id",
      "createdAt": "2026-12-22T00:01:00.000Z"
    }
  ],
  "content": "# Feature PRD\n\nRevised private body.\n"
}
```

Exact revision read (`GET /tasks/{taskId}/documents/{documentId}/revisions/{revisionId}`) returns
that immutable revision and its exact text, including for old revisions and retired documents:

```json
{
  "id": "1c9f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a09",
  "documentId": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "version": 1,
  "role": "prd",
  "mediaType": "text/markdown",
  "content": "# Feature PRD\n\nOriginal private body.\n",
  "createdBy": "github-user-id",
  "createdAt": "2026-12-22T00:00:00.000Z"
}
```

List page (`GET /tasks/{taskId}/documents`) returns metadata-only summaries:

```json
{
  "documents": [
    {
      "id": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
      "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
      "scope": "task",
      "unitId": null,
      "name": "docs/prd.md",
      "version": 2,
      "currentRevision": {
        "id": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
        "version": 2,
        "role": "prd",
        "mediaType": "text/markdown",
        "createdBy": "github-user-id",
        "createdAt": "2026-12-22T00:01:00.000Z"
      },
      "retiredAt": null,
      "createdAt": "2026-12-22T00:00:00.000Z",
      "updatedAt": "2026-12-22T00:01:00.000Z"
    }
  ],
  "nextCursor": null
}
```

## Routes

### `POST /api/kfactory/tasks/{taskId}/documents`

Creates the first revision of a document. Requires an `Idempotency-Key` header. Body fields:
`name` (required logical path), `milestoneId` or `unitId` (optional stable ID, at most one non-null),
`role` (optional declared workflow role or `null`), `mediaType` (optional, default
`text/plain`) and `content` (required UTF-8 text, or base64 image bytes for image media types). The task must be owned by the caller
(`404 not_found` otherwise, including invalid IDs). A non-null scope ID must name a milestone or
unit in the task's current revision, and a non-null `role` must appear in the task's
current pinned configuration revision workflow `documentRoles`; otherwise
`400 invalid_request` without staging content.

Example for milestone `M1`, including an outline with no units (omit `milestoneId` for task scope):

```json
{
  "name": "docs/prd.md",
  "milestoneId": "M1",
  "role": "prd",
  "mediaType": "text/markdown",
  "content": "# Feature PRD\n\nOriginal private body.\n"
}
```

Response `201` (or `200` on replay) is a metadata-only summary. The same name may be created in
another scope, but reusing a name in the same scope for an active or retired document returns
`409 name_conflict`. Exceeding the per-task or per-unit document count returns `409 limit_reached`.

### `GET /api/kfactory/tasks/{taskId}/documents`

Owner-scoped metadata listing. The task must be owned by the caller (`404 not_found` otherwise).
Query parameters:

| Parameter | Meaning |
|---|---|
| `milestoneId` | Optional stable milestone ID; only that milestone's own documents, not its units' files. Must name a current milestone (`404 not_found` otherwise) |
| `unitId` | Optional unit ID; lists only that unit's documents. Must name a unit in the task's current revision (`404 not_found` otherwise) |
| `role` | Optional role filter; matches the current revision role |
| `status` | `active` (default), `retired`, or `all` |
| `limit` | Integer `1..100`, default `20` |
| `cursor` | Opaque `nextCursor` from the previous page |

Without a scope filter the list spans all scopes. Supplying both `milestoneId` and `unitId` returns
`400 invalid_request`. Results are ordered by `(name, id)` ascending. Pagination example for `?limit=1`:

```json
{
  "documents": [
    {
      "id": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
      "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
      "scope": "task",
      "unitId": null,
      "name": "docs/prd.md",
      "version": 2,
      "currentRevision": {
        "id": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
        "version": 2,
        "role": "prd",
        "mediaType": "text/markdown",
        "createdBy": "github-user-id",
        "createdAt": "2026-12-22T00:01:00.000Z"
      },
      "retiredAt": null,
      "createdAt": "2026-12-22T00:00:00.000Z",
      "updatedAt": "2026-12-22T00:01:00.000Z"
    }
  ],
  "nextCursor": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10"
}
```

A cursor is valid when its anchor document still satisfies the request's owner, task, `milestoneId`, `unitId`,
`role` and `status` filters. Reusing a cursor where the anchor no longer matches the current
filters (for example another task or owner, a different milestone or unit, or a status filter
that excludes the anchor), or a malformed cursor, returns `400 invalid_cursor`. Because binding is
anchor-based rather than tied to the original filter set, a broader or omitted filter may accept a
cursor whose anchor still matches. Invalid filters or limits return `400 invalid_request`.

### `GET /api/kfactory/tasks/{taskId}/documents/{documentId}`

Returns the current document read: current summary, full revision index and current revision
text. Invalid IDs, another owner's task/document, or a document belonging to another task return
`404 not_found`. Retired documents remain readable with non-null `retiredAt`; their current pointer
and retained revisions remain available.

### `PATCH /api/kfactory/tasks/{taskId}/documents/{documentId}`

Creates a new immutable content revision and advances the current pointer. Requires an
`Idempotency-Key` header. Body fields: `expectedVersion` (document row version from the latest
summary), `content` (required new UTF-8 text, or base64 image bytes for image media types), `mediaType` (optional; omitted retains the previous
revision's media type) and `role` (optional; omitted retains the previous revision's role, `null`
clears it). The resulting role must be declared in the task's current pinned workflow
`documentRoles` when non-null; otherwise `400 invalid_request`.

Request:

```json
{
  "expectedVersion": 1,
  "content": "# Feature PRD\n\nRevised private body.\n"
}
```

Response `200` is the updated metadata-only summary (`version: 2`, new `currentRevision`). A stale
`expectedVersion` returns `409 stale_version`; a retired document returns `409 document_retired`.
Name and scope are immutable. Example conflict body:

```json
{ "error": "stale_version" }
```

### `POST /api/kfactory/tasks/{taskId}/documents/{documentId}/retire`

Retires a document without deleting its current revision, older revisions or Blob bodies. Requires
an `Idempotency-Key` header and body `{ "expectedVersion": 2 }`. Response `200` is the metadata-only
summary with non-null `retiredAt` and the next document `version`; `currentRevision` and all
revision IDs/content stay readable and downloadable. A stale version returns `409 stale_version`;
an already retired document returns `409 document_retired`. Retired names stay reserved, counts
include retired documents, and default lists exclude them (`status=retired` or `status=all` expose
them).

### `GET /api/kfactory/tasks/{taskId}/documents/{documentId}/revisions/{revisionId}`

Returns the exact immutable revision with metadata and content (UTF-8 text or base64 image bytes).
Earlier revisions, revisions after retirement, and retired documents remain readable. Any invalid ID, foreign owner, wrong task,
wrong document or right document with another document's revision returns `404 not_found`.

### `GET /api/kfactory/tasks/{taskId}/documents/{documentId}/revisions/{revisionId}/download`

Streams the exact revision bytes through KFactory authorization with `Cache-Control: private,
no-store`, `Content-Type: <mediaType>; charset=utf-8` (or `<mediaType>` for images),
`Content-Disposition: attachment; filename="<logical basename>"` (or `inline` when
`?inline=1`) and `X-Content-Type-Options: nosniff`. `HEAD` returns the same status and headers
without a body. Old revisions and retained retired revisions download normally; foreign owners,
wrong tasks/documents/revisions and invalid IDs return `404`. Download bytes are the exact UTF-8
text saved for text revisions and the decoded binary bytes saved for image revisions. Its own
resource `404 not_found` and storage `503 unavailable` responses use empty bodies with
`Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`; shared authentication and
disabled/denied admission refusals preserve their own response bodies and headers.

## Names, scopes, roles and media types

- A document name is 1 to 200 characters, split by `/` into 1 to 10 segments of 1 to 100
  characters, each matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`. Leading/trailing slashes, empty
  segments, `.`/`..` traversal segments, backslashes, leading dots, whitespace, control characters
  and names starting with other punctuation are rejected with `400 invalid_request`. Names are
  case-sensitive and used verbatim as logical paths only.
- Each task, each milestone within it and each unit within it has a separate name namespace, even if
  a milestone and unit share an ID. Partial unique indexes reserve names for life, including retired files.
- On create, omitted or null IDs mean task scope when neither ID is set. Otherwise use one stable
  `milestoneId` or `unitId` (1 to 100 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`). An outline
  milestone needs no plan or units. Unknown IDs return `400 invalid_request` on create and
  `404 not_found` on filtered lists. Removing a milestone or unit from a later task revision does not
  move or delete its files: they remain in unfiltered lists and accessible by document ID.
- Milestone files may carry a declared role for browsing, but do not satisfy task or unit
  `builtin:document_role` conditions and cannot be published as unit-produced artifacts.
- `role` is optional and must match the workflow role grammar (`^[a-z0-9][a-z0-9-]*$`, up to 64
  characters) and be declared in the task's current pinned configuration workflow `documentRoles`.
  Legacy or default workflows with no declared roles still accept unauthored documents without a
  role. Task repinning can change declared roles; existing documents keep stored roles, but new
  revisions must use a declared role or clear it with `role: null`.
- `mediaType` defaults to `text/plain` and must be a lowercase supported UTF-8 text type or image type:
  `text/<token>`, `application/json`, `application/xml`, `application/toml`, `application/yaml`,
  `application/x-yaml`, an `application/*+json` / `application/*+xml` structured type, or
  `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`. Unsupported binary types
  (`application/octet-stream`, `application/pdf`, archives, etc.) and media-type parameters are
  rejected with `400 invalid_request`. Text content must be well-formed UTF-8 text of 1 to
  `1,000,000` characters without NUL bytes; image content must be valid base64 within the image
  size limit.

## Pagination, idempotency and concurrency

- List pagination is cursor-based with deterministic `(name, id)` ordering. Cursor binding checks
  that the anchor document still matches the request's owner, task, milestone, unit, role and status filters:
  a cursor whose anchor no longer matches (another scope or a narrower or incompatible filter) or
  a malformed cursor returns `400 invalid_cursor`, while a broader or omitted filter may accept a
  cursor whose anchor still matches. `nextCursor` is null on the final page.
- Writes require an `Idempotency-Key` header: 1 to 200 printable ASCII characters without spaces
  (`\x21-\x7E`), scoped to the authenticated owner and operation (`documents.create`,
  `documents.revise`, `documents.retire`). Fingerprints cover the normalized create payload
  (including `unitId: null`, `role: null` and default `mediaType`) or revise/retire payload with
  omitted optional fields distinguished from explicit values. Only a non-null `milestoneId` adds
  to the create fingerprint, preserving earlier task and unit replays.
- Reusing a key with the same payload replays the stored metadata-only summary without creating
  another document, revision, pinned content or journal entry. Reusing a key with a different
  payload returns `409 idempotency_conflict`. Staged content from a racing duplicate, conflict,
  stale edit, retired rejection or failed write is discarded; ready content pinned by existing
  revisions is never deleted.
- Create locks the task row inside the idempotent transaction before rechecking name collisions
  and per-task/per-unit counts, then inserts the document, revision, published content and journal
  entry in one transaction. Revise and retire use conditional updates on
  `(document id, owner, task id, version)`; concurrent edits with the same `expectedVersion`
  produce one winner and `409 stale_version` for losers. Failed Blob staging or transaction
  rollback leaves the previous current revision, old revisions and document state unchanged.

## Payload and content limits

| Limit | Value |
|---|---|
| Request body | 2 MiB (`2,097,152` bytes), enforced before JSON parsing; larger returns `413` |
| Document `content` | 1 to `1,000,000` characters; well-formed UTF-8 text without NUL, or valid base64 image data up to `750,000` decoded bytes |
| `name` | 1 to `200` characters, 1 to `10` `/`-separated segments of 1 to `100` characters each |
| `mediaType` | 1 to `100` characters; supported UTF-8 text and image media types only |
| `role` | Optional, 1 to `64` characters matching `^[a-z0-9][a-z0-9-]*$`; declared in the pinned workflow |
| Documents per task | 0 to `1000`, including milestone-scoped, unit-scoped and retired documents |
| Documents per unit | 0 to `50`, including retired documents |
| Revisions per document | Unbounded history retained while the owner exists; every revision is immutable and pinned |
| List page | `limit` 1 to 100, default 20 |

Content limits count JavaScript string characters (UTF-16 code units). Request byte and content
character limits are both enforced. Document reads return one document's current body; exact
revision reads and downloads return one revision body. There is no hard-delete route.

## Audit and metadata guarantees

Document writes append metadata-only task journal entries visible through
`GET /api/kfactory/tasks/{taskId}/journal`:

```json
{
  "id": "d4a5b6c7-...",
  "timestamp": "2026-12-22T00:01:00.000Z",
  "actor": { "kind": "user", "userId": "github-user-id" },
  "action": "revise_document",
  "target": "document:4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
  "outcome": "accepted",
  "planId": null,
  "taskId": "0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f",
  "documentId": "4f8f6c1e-6d1b-4a1c-8f16-5f5d3f6e2a10",
  "documentRevisionId": "9b3f4d9c-6f6f-4f31-8b6c-2f4b2f6c7a11",
  "version": 2
}
```

Actions are `create_document`, `revise_document` and `retire_document`. Entries include who acted,
which task/document/revision and document version, action, target, outcome and timestamps only;
they never include content text, names, roles, media types, content IDs, object keys or provider
URLs. Replays, conflicts, stale edits, rejected requests and retired rejections add no journal
entries and never delete pinned history rows or ready Blob objects.

## Errors

KFactory JSON route errors use `{ "error": "<code>" }` with `private, no-store` and nosniff
headers. The revision download route is a stream-download exception: its own `404 not_found` and
`503 unavailable` responses use empty bodies with `Cache-Control: private, no-store` and
`X-Content-Type-Options: nosniff`. Authentication failures are passed through from the shared auth
layer and preserve their own status and JSON body shape, still under `private, no-store`; empty
disabled/denied admission refusals preserve their own headers.

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_idempotency_key`, `invalid_cursor` (or preserved shared auth failure body) |
| 400, 401, 403, 503 | Shared auth failure response body (preserved JSON; private no-store; may include retry metadata) |
| 403 | `cross_origin_request` (browser-session origin proof missing or mismatched) |
| 404 | `not_found` (missing, foreign, wrong-task, wrong-document/revision, or invalid IDs) or empty disabled/denied admission refusal |
| 409 | `stale_version`, `idempotency_conflict`, `name_conflict`, `document_retired`, `limit_reached` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` (browser-session write requires JSON) |
| 503 | `unavailable` (storage dependency unavailable; details are never disclosed) or empty access unavailable |

`404 not_found` and `503 unavailable` on the revision download route use the empty-body stream
responses described above; disabled or denied admission refusals are empty `404` or `503`
responses on all routes. `HEAD` is rejected with `405` on JSON document routes and is supported on
the revision download route. Invalid payloads, names, media types, content, roles, scopes and
limits return errors without staging content or revealing whether a referenced record exists
elsewhere.
