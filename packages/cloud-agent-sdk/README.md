# @kilocode/cloud-agent-sdk

## Notification projection

`projectKilo2Notification` turns synthetic notification messages into notices,
except for cloud-originated prompts whose metadata `source` is one of
`callback`, `review`, `wakeup`, `queued`, or `optimistic`. These message
classifications must remain user turns even when their metadata matches the
notice or instruction schemas, or their text is a reminder-only system block,
so they bypass both notice and reminder projection.

## Create-session command contract

`create_session` has two wire forms sharing the same payload builder and
command runner:

- Session-scoped viewer command sent on the user-web socket.
- Connection-scoped path via `createRemoteSessionOnConnection`, which targets a
  specific CLI viewer connection and omits `sessionId` so a fresh
  `KiloSessionId` is provisioned.

Its success body is the strict `protocolVersion: 1` envelope (see
`createSessionResponseV1Schema`). Anything outside that shape — extra fields,
missing fields, the wrong protocol version, or a non-string `sessionID` — is
rejected; the relay is the source of truth for this envelope and any drift must
fail closed.

The parser returns `{ ok: true, kiloSessionId }`, where `kiloSessionId` carries
the wire `sessionID` as a branded `KiloSessionId` so downstream consumers cannot
accidentally pass a cloud-agent session ID into a session-scoped transport.
