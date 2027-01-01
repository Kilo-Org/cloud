# Cloud Agent SDK `create_session` retry behavior

`create_session` is sent on the user-web socket by both the session-scoped
(`cli-live-transport.ts`) and connection-scoped (`createRemoteSessionOnConnection`)
create paths through the shared `executeCreateSessionCommand` runner. The
runner builds the wire data and durable mutation IDs, sends the extended
attempt, and bare-retries old CLIs exactly once with `{ protocolVersion: 1 }`
when the CLI rejects the extended shape with `invalid create_session command`.

## Clone-source exclusion

The bare retry is gated in `executeCreateSessionCommand`: it requires a
non-clone extended field (`agent`, `model`, `orgId`, or `directory`) and the
absence of `cloneFromKiloSessionId`. A create carrying
`cloneFromKiloSessionId` never bare-retries: a bare retry would create a fresh
session instead of cloning, so the delivered error is rethrown.

`isInvalidCreateSessionCommand` only inspects the delivered
`CommandDeliveredError` message and has no clone context; the caller enforces
the clone exclusion.

## Mutation identities

The extended attempt and the bare retry use distinct durable identities
(`${key}:ext` for the extended attempt and `${key}:bare` for the bare retry).
They must not share an identity, because the relay dedupes by `mutationId` and
would otherwise replay the extended attempt's stored `invalid create_session
command` error to the bare retry.

## Regression coverage

`packages/cloud-agent-sdk/src/create-session.test.ts` covers both the
clone no-retry path and the single non-clone bare retry with distinct
mutation identities.
