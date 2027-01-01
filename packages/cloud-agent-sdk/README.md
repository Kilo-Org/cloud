# @kilocode/cloud-agent-sdk

Client-safe cloud agent session SDK shared by the web, mobile and extension apps.

## `create_session` wire forms

`packages/cloud-agent-sdk/src/create-session.ts` owns the shared helpers for the two wire forms of the `create_session` command:

- **Session-scoped viewer form** (`createSession` on the user-web socket): fenced to a known Kilo session ID.
- **Connection-scoped spawn form** (`createRemoteSessionOnConnection`): targets a specific CLI viewer connection and omits `sessionId` on the wire so the CLI provisions a fresh session.

Each successful response body is the strict `protocolVersion: 1` envelope validated by `createSessionResponseV1Schema`. Anything outside that shape is rejected.
