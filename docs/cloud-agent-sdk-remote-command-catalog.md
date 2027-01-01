# Cloud Agent SDK remote command state

`RemoteCommandState` in `packages/cloud-agent-sdk/src/remote-command-catalog.ts`
surfaces non-fatal command discovery to the chat composer.

## Command cache

`commands` is always present and carries the last known valid catalog.
Successful discovery replaces it with the new catalog. Transient same-owner
failures, loading, and idle states keep the prior valid commands. Owner
replacement or disconnect and malformed, oversized, or upgrade-required
failures clear it to `[]`.

## `canExitSession`

`canExitSession` is the CLI-advertised flag from a successful catalog parse:

- `true` when that catalog advertises support for the `exit_cli`
  session-detach wire command;
- `false` when it explicitly advertises `false`;
- `undefined` when the flag is absent (old or unknown CLIs).

It is also cleared to `undefined` in every non-success state: while command
discovery is loading, on failure (transient refresh error, malformed or
oversized catalog, upgrade-required, legacy no-commands), and on owner
replacement or disconnect. Consumers must gate on
`state.canExitSession === true` and fail closed otherwise; an explicit
`false` and an absent `undefined` are treated identically by that gate.

## Non-fatal refresh failures

`refresh: 'error'` indicates a failed discovery. Transient same-owner failures
retain the prior catalog, while malformed catalog parses and
`CATALOG_TOO_LARGE` responses clear it to `[]`. `refresh: 'upgrade-required'`
indicates a relay-reported `CLI_UPGRADE_REQUIRED` that requires the user to
upgrade the CLI and also clears the catalog to `[]`. In both cases the
`message` field carries the actionable copy.
