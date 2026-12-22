# Factory configuration API

This contract is for task-pin and profile-publishing consumers of the owner-scoped personal Factory
API. All routes share the `/api/factory` prefix and require supported personal authentication
(browser session or personal device-session bearer token) plus current `can_access_factory`
permission. Identity comes only from authentication; owner IDs are never accepted from request
parameters or bodies, and object keys and provider URLs are never accepted or returned. Responses
use `Cache-Control: private, no-store`.

Authentication failures preserve the shared auth response (status `400`, `401`, `403`, or `503`
with its JSON body such as `{ "success": false, "error": "..." }` and any retry metadata) under
`private, no-store`. Factory-off, denied-permission and unavailable admission refusals are empty
`404` or `503` responses. Browser-session configuration writes additionally require the app-origin
proof (an `Origin` matching the app origin with no `Sec-Fetch-Site` or `Sec-Fetch-Site: same-origin`,
or no `Origin` with `Sec-Fetch-Site: same-origin`; a matching `Origin` with a conflicting
`Sec-Fetch-Site` is refused) and `Content-Type: application/json`; personal bearer tokens are exempt
from that browser-only check.

A configuration is a personal planning setup: one current immutable revision references an
editable orchestrator prompt and named skills. Prompt and skill text is stored only in private Blob
objects; Factory PostgreSQL stores owners, version numbers and content references. Saving a
configuration never creates, connects or publishes a Cloud Agent profile and never launches work.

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

Immutable revision read (contains text read from private Blob; skills are sorted by name):

```json
{
  "id": "f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a",
  "configurationId": "3fc551e5-4674-4258-abc8-3a21a75807ef",
  "version": 2,
  "createdAt": "2026-12-22T00:01:00.000Z",
  "prompt": "You are the orchestrator ...",
  "skills": [{ "name": "milestone-planning", "text": "# Milestone planning ..." }]
}
```

`version` is the configuration version and the revision's monotonic revision number. A new
configuration starts at version `1` with an immutable revision containing the editable starter
orchestrator prompt and an empty skill list. Edits create version `N + 1` and a new immutable
revision ID; earlier revisions and their text remain readable unchanged.

## Routes

### `POST /api/factory/configurations`

Creates a configuration with the starter prompt. Required header: `Idempotency-Key`. The body is
optional or `{}` (unknown fields are rejected).

- `201`: configuration summary for the created version `1` revision.
- `200`: replay of the same idempotent create, returning the stored summary.
- `400 invalid_idempotency_key` / `invalid_request`.
- `403 cross_origin_request` / `415 unsupported_media_type`: browser-session write origin or
  content-type refusal.
- `409 idempotency_conflict`: the same key was used for a different request.
- `413 payload_too_large`, `400`/`401`/`403`/`503` authentication failure, empty `404`/`503`
  admission refusal, `503 unavailable`.

### `GET /api/factory/configurations`

Returns `{ "configurations": [ConfigurationSummary, ...] }` for the authenticated owner, ordered by
`createdAt` then `id`. There is no cursor on this list in M0; each response is bounded by the
owner's configurations.

### `GET /api/factory/configurations/{configurationId}`

Returns the owner's configuration summary, or `404 not_found` for a missing, invalid or foreign ID.
Use the revision route to read prompt and skill text.

### `PATCH /api/factory/configurations/{configurationId}`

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
- At least one of `prompt` or `skills` is required.
- `prompt` replaces the orchestrator prompt when present; omit it to keep the current prompt.
- `skills` replaces the entire named-skill set when present: include kept/updated skills, add new
  names, and omit removed names. Omit `skills` to keep the current skill set. Skill names are
  stable; each revision exposes a full snapshot.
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

### `GET /api/factory/configurations/{configurationId}/revisions/{revisionId}`

Returns the immutable revision read for an owner-owned configuration and matching revision ID.
Returns `404 not_found` when either ID is invalid, belongs to another owner, or the revision belongs
to another configuration. This is the version-specific read for task pins and profile publishing.
The returned revision never changes, even after later edits; a failed upload or rejected edit leaves
the prior current revision and this revision readable.

### `GET /api/factory/configurations/{configurationId}/journal`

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

Entries record who changed which configuration/revision at which version, action
(`create_configuration` or `revise_configuration`), target and outcome. They never contain prompt,
skill or other user text.

## Idempotency and concurrency

- Writes require an `Idempotency-Key` header: 1 to 200 printable ASCII characters without spaces
  (`\x21-\x7E`). Keys are scoped to the authenticated owner and write operation.
- The request fingerprint covers the normalized payload: for edits,
  `{ configurationId, expectedVersion, prompt?, skills? }` with skills sorted by name. Reusing a key
  with the same payload replays the stored response once without creating another revision or
  journal entry; any content staged by a racing duplicate, conflict, stale edit or failed write is
  discarded. Reusing a key with a different payload returns `409 idempotency_conflict`.
- A create replay returns the originally stored configuration summary (`200`) even if the
  configuration was edited later. An edit replay returns its original summary.
- Edits apply the version change with a conditional update in one PostgreSQL transaction with the
  new revision, skill rows and journal entry. A concurrent or stale edit returns
  `409 stale_version`; clients must re-read the latest configuration and retry with a new idempotency
  key or the new `expectedVersion` and payload.

## Payload and content limits

| Limit | Value |
|---|---|
| Request body | 2 MiB (`2,097,152` bytes), enforced before JSON parsing; larger returns `413` |
| `prompt` | 1 to `100,000` characters |
| `skills` per configuration | 0 to `50` |
| Skill `name` | 1 to `100` characters matching `^[a-z0-9][a-z0-9-]*$`; unique within a revision |
| Skill `text` | 1 to `100,000` characters |
| Provided `prompt` + skill text per request | at most `500,000` characters |
| Maximum skill text in one revision | at most `500,000` characters (skills are replaced in full) |
| Maximum text in one revision | at most `600,000` characters (`100,000` prompt plus up to `500,000` skill text) |
| Journal page | `limit` 1 to 100, default 20 |

Text limits count JavaScript string characters (UTF-16 code units). A request that changes skills
sends the complete skill set, so its skill text (plus any provided prompt) stays within the
500,000-character request cap. A later prompt-only edit can add up to 100,000 prompt characters
without resending skills, so one revision is bounded by 600,000 characters. Consumers should bound
reads. There is no delete or rename configuration route in this contract.

## Task-pin and profile consumer contract

- A task pins the chosen `configurationRevisionId` (and its `configurationId`) and reads that
  immutable revision for its work. Never resolve a historical task pin by following the mutable
  configuration's `currentRevisionId`; repinning must be an explicit owner action.
- Profile publishing reads the selected immutable revision by ID, checks personal ownership and
  Cloud permissions separately, and copies the revision's prompt and named skills to the dedicated
  personal profile only on an explicit publish request. Saving a configuration never mutates
  Cloud profile tables, and isolated Cloud permission or profile conflicts do not alter
  configuration versions.
- Revisions reference only privately staged `content_versions` rows owned by the configuration
  owner. Consumers must not accept caller-supplied content IDs, object keys or provider URLs.
- Journal reads are audit metadata only; consumers must not expect prompt or skill text there.

## Errors

Factory route errors use `{ "error": "<code>" }` with `private, no-store` and nosniff headers.
Authentication failures are passed through from the shared auth layer and preserve their own status
and JSON body shape (for example `{ "success": false, "error": "..." }`), still under
`private, no-store`.

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_idempotency_key`, `invalid_cursor` (or preserved shared auth failure body) |
| 400, 401, 403, 503 | Shared auth failure response body (preserved JSON such as `{ "success": false, "error": "..." }`; private no-store; may include retry metadata) |
| 403 | `cross_origin_request` (browser-session write origin proof missing or mismatched) |
| 404 | `not_found` (missing, foreign, or invalid IDs) or empty disabled/denied admission refusal |
| 409 | `stale_version`, `idempotency_conflict` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` (browser-session write requires JSON) |
| 503 | `unavailable` (storage dependency unavailable; details are never disclosed) or empty access unavailable |

`HEAD` is rejected with `405` on the configuration routes. Factory-off, denied-permission and
unavailable admission refusals are empty private `404`/`503` responses; authentication failures
return the shared auth response described above.
