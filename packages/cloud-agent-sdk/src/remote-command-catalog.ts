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
 * Successful discovery replaces it with the new catalog; `loading` and
 * transient same-owner refresh failures retain the prior valid commands.
 * Malformed catalogs and `CATALOG_TOO_LARGE` responses emit
 * `refresh: 'error'` while clearing `commands` to `[]`; a relay-reported
 * `CLI_UPGRADE_REQUIRED` emits `refresh: 'upgrade-required'` while clearing
 * `commands` to `[]`; legacy `unknown command` responses emit
 * `refresh: 'idle'` while clearing `commands` to `[]`; and owner
 * replacement/disconnect emits `refresh: 'idle'` while clearing `commands`
 * to `[]` when a previous owner existed (transitioning from no owner
 * preserves the cache).
 *
 * `canExitSession` mirrors the CLI-advertised flag from the latest valid
 * catalog: `true` when the connected CLI supports the `exit_cli`
 * session-detach wire command, `undefined` for old / unknown CLIs that
 * never report it. The mobile /exit flow gates on
 * `state.canExitSession === true`; anything else fails closed against the
 * non-retryable upgrade message.
 *
 * `message` carries the actionable copy for `refresh: 'error'` and
 * `refresh: 'upgrade-required'` states.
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
