/**
 * Remote CLI command catalog — strict, bounded parser owned by the SDK.
 *
 * The wire format is protocol v1. The CLI may send at most 256 commands,
 * 32 hints each, 2,000 characters per string, and a serialized payload of
 * 512 KiB measured in UTF-8 bytes. Skill-sourced commands are kept by both
 * paths: this parser hands them to the remote CLI composer, and the cloud-agent
 * wrapper keeps them in its own catalog before `commands.available`, applying
 * the same 256-command / 512 KiB limits on a best-effort basis: it drops
 * non-skill rows first and never drops a skill row, so a catalog whose skill
 * rows alone exceed a bound is returned over that bound and would not satisfy
 * this parser's `.max(256)` / 512 KiB schema. The resulting catalog is the
 * existing `SlashCommandInfo` shape consumed by the chat composer.
 */
import type { SlashCommandInfo } from './schemas';
import { remoteCommandCatalogV1Schema } from './schemas';

export {
  REMOTE_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  REMOTE_COMMAND_MAX_COMMANDS,
  REMOTE_COMMAND_MAX_HINTS,
  REMOTE_COMMAND_MAX_STRING_LENGTH,
  remoteCommandCatalogV1Schema,
} from './schemas';
export type { RemoteCommandCatalogV1 } from './schemas';

export type RemoteCommandParseResult =
  | { ok: true; commands: SlashCommandInfo[]; canExitSession?: boolean | undefined }
  | { ok: false; reason: 'invalid' };

/**
 * Non-fatal command-discovery state surfaced to the chat composer.
 *
 * `commands` is always present: it carries the last known valid catalog so
 * consumers can render suggestions without tracking the cache separately.
 * Successful discovery replaces it with the new catalog; transient same-owner
 * failures, loading, and idle states keep the prior valid commands. Owner
 * replacement/disconnect and malformed/oversized/upgrade-required failures
 * clear it to `[]`.
 *
 * `canExitSession` is the CLI-advertised flag from a successful catalog parse:
 * `true` when that catalog advertises support for the `exit_cli`
 * session-detach wire command, `false` when it explicitly advertises
 * `false`, and `undefined` when the flag is absent (old / unknown CLIs).
 * It is also cleared to `undefined` in every non-success state: while command
 * discovery is loading, on failure (transient refresh error, malformed or
 * oversized catalog, upgrade-required, legacy no-commands), and on owner
 * replacement or disconnect. Consumers must gate on
 * `state.canExitSession === true` and fail closed otherwise; an explicit
 * `false` and an absent `undefined` are treated identically by that gate.
 *
 * `refresh: 'error'` indicates a failed discovery: transient same-owner
 * failures retain the prior catalog, while malformed catalog parses and
 * `CATALOG_TOO_LARGE` responses clear it to `[]`; `refresh: 'upgrade-required'`
 * indicates a relay-reported `CLI_UPGRADE_REQUIRED` that requires the user to
 * upgrade the CLI and also clears the catalog to `[]`; the `message` field
 * carries the actionable copy in both cases.
 */
export type RemoteCommandState = {
  ownerConnectionId: string | null;
  refresh: 'idle' | 'loading' | 'error' | 'upgrade-required';
  commands: SlashCommandInfo[];
  canExitSession?: boolean | undefined;
  message?: string | undefined;
};

/**
 * Parse a remote command catalog response from the CLI.
 *
 * Returns the trimmed `SlashCommandInfo[]` for the chat composer, or a
 * structured `invalid` result so callers can distinguish a malformed or
 * oversized payload from a transport-level failure.
 *
 * The remote schema is `.strict()` and outputs a shape that is already
 * structurally identical to `SlashCommandInfo` (the transform re-emits every
 * entry verbatim, normalising an omitted `hints` to an empty array), so no
 * per-entry re-parse is needed.
 */
export function parseRemoteCommandCatalog(raw: unknown): RemoteCommandParseResult {
  const parsed = remoteCommandCatalogV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  return { ok: true, commands: parsed.data.commands, canExitSession: parsed.data.canExitSession };
}
