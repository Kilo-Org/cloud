# KFactory task messages API

Task-scoped messages let independent clients working for the same owner coordinate progress, questions, replies, blockers and results without turning communication into evidence or machine-state commands. The API runs under `/api/kfactory/tasks/{taskId}/messages` with the same human-credential admission and explicit workspace-scope selection, owner/task checks, browser-origin rules and private storage boundary as the rest of the workspace-scoped API.

A message is informational only. Posting an `update`, `question`, `reply`, `blocker` or `result` never changes a task, unit, checklist, document, hold, approval or worker state, never accepts an output and never authorizes work.

## Authentication and transport

- Use the normal workspace-scoped admission: browser sessions or device-session bearer tokens that pass the current `can_access_factory` grant, with `X-KiloCode-OrganizationId` set explicitly for organization workspaces (matching any signed binding and live membership) or omitted for Personal. Identity and workspace scope are derived from authentication and header only; never send `actor`, `ownerId`, `userId`, `organizationId`, `status`, `accepted`, `hold` or `authorize` fields.
- Message JSON responses use `Cache-Control: private, no-store`, `Content-Type: application/json` and `X-Content-Type-Options: nosniff`. Authentication failures preserve the shared auth response (status `400`, `401`, `403`, or `503` with its JSON body and any retry metadata) under `private, no-store`. KFactory-off, denied-permission and unavailable admission refusals are empty `404` or `503` responses. `HEAD` returns an empty `405` with `Cache-Control` and an `Allow` header. An applied `POST` create returns `201`; an idempotent replay returns `200`.
- Personal bearer writes are allowed without browser origin headers. Browser-credential writes must come from an allowed app origin and use `Content-Type: application/json`; cross-origin browser writes return `403 cross_origin_request` and other media types return `415 unsupported_media_type`.
- `POST` requires a non-empty ASCII `Idempotency-Key` header (1-200 visible characters). Replaying the same key and normalized payload returns the original summary with status `200`; reusing the key with a different payload returns `409 idempotency_conflict`.

## Endpoints

| Method | Path | Purpose |
|:---|:---|:---|
| `GET` | `/api/kfactory/tasks/{taskId}/messages` | List metadata-only message summaries with stable cursor paging and filters |
| `POST` | `/api/kfactory/tasks/{taskId}/messages` | Append an update, question, reply, blocker or result |
| `GET` | `/api/kfactory/tasks/{taskId}/messages/{messageId}` | Read one metadata summary with its exact private body |

`HEAD` returns `405` with an `Allow` header. There are no update or delete endpoints: corrections are appended as new messages, and reads never write. Messages are immutable; the database runtime role has only `SELECT` and `INSERT` on `factory.messages`.

### Create a message

`POST /api/kfactory/tasks/{taskId}/messages`

Required body fields:

- `kind`: `update`, `question`, `reply`, `blocker` or `result`.
- `body`: 1-100,000 Unicode characters (code points) in valid UTF-8 without NUL bytes. Body text is stored only in private versioned content storage and returned only by the single-message read endpoint.

Optional fields:

- `sourceUnitId`: current task-revision unit the author is reporting from (context, not identity).
- `targetUnitId`: current task-revision unit the message addresses. Omit both unit fields for a task-wide message.
- `replyToMessageId`: required for `kind: "reply"` and forbidden for every other kind. The parent message must belong to the same owner and task.
- `documentRevisionId`: exact document revision in the same owner and task to pin and follow. A non-current historical revision remains valid; the response includes both `documentId` and `documentRevisionId`.

The server derives `actor` as the authenticated owner user (`{"kind":"user","userId":"..."}`) and sets `threadId` to the new message id for root messages or the parent thread's root id for replies. The response is a summary without `body`:

```json
{
  "id": "7f3a7a27-1c4f-4a1e-9d18-4a3f0c5e1b61",
  "taskId": "6e6b3e33-5a4b-4e2d-bf2c-2a0c1e4e2a10",
  "kind": "question",
  "actor": { "kind": "user", "userId": "user_123" },
  "sourceUnitId": "unit-a",
  "targetUnitId": "unit-b",
  "replyToMessageId": null,
  "threadId": "7f3a7a27-1c4f-4a1e-9d18-4a3f0c5e1b61",
  "documentId": "c7f5c6ab-0d5d-4d1c-a1e1-9a2f2e1a0b77",
  "documentRevisionId": "5c2e1d1f-4dc4-4dc7-9c94-3a9e1f2c4b12",
  "version": 1,
  "createdAt": "2026-12-24T00:30:00.000Z"
}
```

`body` is never included in create/list summaries, idempotency records or journal entries.

### List messages

`GET /api/kfactory/tasks/{taskId}/messages`

Query parameters (each may appear at most once; unknown parameters are rejected):

- `kind`: filter by message kind.
- `sourceUnitId`: filter by source unit (must be in the task's current revision).
- `targetUnitId`: filter by addressed target unit (must be in the task's current revision).
- `threadId`: return the root message and all replies in that thread, ordered by creation sequence.
- `replyToMessageId`: return direct replies to that message.
- `openQuestions=true`: return only `question` messages whose thread has no reply yet. A reply in the thread resolves the question from this view without editing history.
- `limit`: `1`-`100`, default `20`.
- `cursor`: opaque id from the previous page's `nextCursor`. The anchor message must still match the owner, task and every active filter; a stale, cross-task or foreign cursor returns `400 invalid_cursor`.

The response is `{ "messages": [...], "nextCursor": "..." | null }` in stable creation-sequence order. Resume with `cursor=<previous nextCursor>` until `nextCursor` is `null`; a resumed page never repeats the previous page's items.

### Read a message

`GET /api/kfactory/tasks/{taskId}/messages/{messageId}` returns the summary plus the exact `body`. A message from another owner or task, or an unknown id, returns `404 not_found` without revealing metadata.

## Ownership, privacy and audit behavior

- Every read and write joins the authenticated owner and task. Cross-owner tasks, messages, document revisions, units and threads are never readable or linkable.
- Unit addressing and document-revision links are validated routing/context links, not permission grants; all access still goes through owner/task admission.
- Body text lives only in private versioned content storage (`content_versions` plus the private Blob store). The database message row stores metadata, links and the content id only.
- Each accepted write appends one metadata-only journal entry: `action: "create_message"`, `target: "message:<messageId>"`, `taskId`, message `version: 1`, actor and optional `documentId`/`documentRevisionId` attribution. Journal entries and fixed server warnings never contain message text, content keys, tokens or credentials.
- Rejected writes discard staged content; failed uploads leave no pending message rows. Reads never write journal, idempotency or content state.

## Limits and errors

| Limit | Value |
|:---|:---|
| Request JSON body | 1 MiB (larger returns `413 payload_too_large`) |
| Message body | 1-100,000 Unicode characters (code points), valid UTF-8, no NUL bytes |
| Unit id | 1-100 characters, `^[A-Za-z0-9][A-Za-z0-9._-]*$` |
| List limit | 1-100, default 20 |
| Idempotency key | 1-200 visible ASCII characters |

| Status | Error | Meaning |
|:---|:---|:---|
| `400` | `invalid_request` | Invalid JSON, schema/identity fields, unit or document-revision link, reply target, thread/filter id, or query parameter |
| `400` | `invalid_idempotency_key` | Missing or malformed `Idempotency-Key` |
| `400` | `invalid_cursor` | Malformed cursor or cursor anchor no longer matches owner, task or filters |
| `403` | `cross_origin_request` | Browser-credential write from a disallowed origin |
| `404` | `not_found` | Unknown/foreign owner or task, message, thread, unit filter or reply filter |
| `409` | `idempotency_conflict` | Same idempotency key reused with a different payload |
| `413` | `payload_too_large` | Request body exceeds the request limit |
| `415` | `unsupported_media_type` | Browser-credential write without JSON content type |
| `503` | `unavailable` | Admission or storage unavailable; response values are never logged |

## Safe use from independent local sessions

Independent local agent sessions working for one owner can coordinate without a chat service, presence, delivery guarantees, live wakeups or direct worker control:

1. Each session authenticates separately with the owner's device-session bearer token or a bound browser session and keeps its own local cursor state. Do not share tokens through message bodies, prompts, files or shell history.
2. To ask another unit or session for information, post a `question` with `sourceUnitId`, `targetUnitId` and any exact `documentRevisionId` context; the responder posts a `reply` with `replyToMessageId` set to that question (or a later message in the same thread) and its own source unit.
3. Poll `GET /api/kfactory/tasks/{taskId}/messages?openQuestions=true` to discover outstanding questions, then `threadId=<questionId>` to read the whole thread. Poll task-wide updates with `kind=update` or `targetUnitId=<unit>`.
4. Always pass the returned `nextCursor` to resume a filtered list, and re-read a message's body through the single-message endpoint when exact text is needed. Treat every message as informational context; verify work through the task, document revision or other authoritative API before acting.
5. To correct an earlier statement, append a new message or reply that references the original thread or document revision. Never expect an edit or delete: history is append-only and reads do not mutate state.

## Migration and runtime grant

The additive migration `apps/web/src/lib/kfactory/migrations/0009_task_messages_factory_api.sql` creates `factory.messages` with its indexes and constraints; it does not alter existing tables or the `factory_migrations` ledger. On a database provisioned from the KFactory runbook, apply the additive runtime grant for `factory_app` after the migration; it is also recorded in `docs/kfactory-operations.md`:

```sql
GRANT SELECT, INSERT ON factory.messages TO factory_app;
GRANT USAGE, SELECT ON SEQUENCE factory.messages_sequence_seq TO factory_app;
```

The sequence grant is required so `INSERT` can allocate the stable creation sequence; the runtime role must not receive `UPDATE`, `DELETE`, `TRUNCATE` or ownership on `factory.messages`. Messages and their journal attribution are append-only.
