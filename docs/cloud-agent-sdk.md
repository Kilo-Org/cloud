# Cloud Agent SDK `create_session`

`@kilocode/cloud-agent-sdk` is the client-safe session SDK shared by the web,
mobile and extension apps. The `create_session` command and its shared helpers
live in `packages/cloud-agent-sdk/src/create-session.ts`.

## Wire forms

The SDK uses two forms of `create_session`:

- **Session-scoped viewer form** (`createSession` on the live CLI transport):
  sent on the user-web socket for a known Kilo session ID, which fences the
  command to the session's active CLI viewer connection.
- **Connection-scoped spawn form** (`createRemoteSessionOnConnection`): targets
  a specific CLI viewer connection by `connectionId` and omits `sessionId` on
  the wire so the CLI provisions a fresh Kilo session for the remote spawn flow.

Both forms share the wire-data builder, durable mutation-ID helpers and
`executeCreateSessionCommand` runner.

## Wire payload

`buildCreateSessionWireData` produces the protocol v1 payload:

- `protocolVersion: 1`
- optional inheritance fields `agent`, `model` (`providerID`, `modelID` and
  optional `variant`), `orgId` and `directory`, forwarded only when defined
- optional clone fields `cloneFromKiloSessionId` and `cloneUpToMessageId`, where
  the clone cut is forwarded only beside its clone source

## Response envelope

The only valid success body is the strict `protocolVersion: 1` envelope
validated by `createSessionResponseV1Schema`:

- `protocolVersion`, must be `1`
- `sessionID`, a valid Kilo session ID

Extra fields, missing fields, the wrong protocol version or an invalid
`sessionID` are rejected; the relay is the source of truth for this envelope
and any drift fails closed.

`parseCreateSessionResponse` converts the raw reply into a discriminated result:
`{ ok: true, kiloSessionId }` with a `KiloSessionId`-branded ID, or
`{ ok: false, reason: 'invalid' }`. The brand keeps a cloud-agent session ID
from being passed into a session-scoped transport.

`createRemoteSessionOnConnection` resolves with the raw, unparsed reply; callers
must pass it through `parseCreateSessionResponse` before using the session ID.

## Old-CLI retry and durable mutation IDs

`executeCreateSessionCommand` sends the extended wire payload first. When the
payload carries non-clone extended fields (`agent`, `model`, `orgId` or
`directory`) and the CLI rejects it with the delivered error
`invalid create_session command`, the runner retries once with the bare
`{ protocolVersion: 1 }` payload. Other errors are rethrown, and a clone request
never takes the bare retry because that would create a fresh session instead of
cloning.

When the caller supplies a create intent key (`mutationId`), the extended
attempt and the bare retry derive distinct durable wire identities
(`${key}:ext` and `${key}:bare`). The relay dedupes by `mutationId`, so sharing
one identity would replay the extended attempt's stored
`invalid create_session command` error to the bare retry. A retry of the same
intent reuses the same identities so the relay can replay the stored terminal
result. Without a caller key, the wire omits `mutationId` and the relay falls
back to a per-wire random correlation id. Keys whose derived identity would
exceed the relay bound are rejected by `createSessionWireMutationIds`.
