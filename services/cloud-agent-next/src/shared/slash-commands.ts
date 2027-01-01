import type { SlashCommandCatalogStatus, SlashCommandInfo } from '@kilocode/app-shared/cloud-agent';
import {
  DEFAULT_SLASH_COMMANDS,
  DEFAULT_SLASH_COMMANDS_SOURCE,
} from './default-slash-commands.generated';

/**
 * Catalog bounds shared with the remote CLI catalog
 * (`packages/cloud-agent-sdk/src/schemas.ts`) and the shared contract in
 * `@kilocode/app-shared/cloud-agent`. The wrapper build copies only
 * `src/shared` and `wrapper`, so these values cannot come from a workspace
 * package at runtime; a parity test in `slash-commands.test.ts` keeps them
 * equal to the shared contract.
 */
export const SLASH_COMMAND_CATALOG_MAX_COMMANDS = 256;
export const SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES = 512 * 1024;
/**
 * The ceilings no catalog passes. Skills may exceed the bounds above, so a session with many of
 * them keeps offering all, but the catalog is one Durable Object value (2 MiB at most).
 */
export const SLASH_COMMAND_CATALOG_CEILING_COMMANDS = 1024;
export const SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES = 1024 * 1024;

export {
  DEFAULT_SLASH_COMMANDS,
  DEFAULT_SLASH_COMMANDS_SOURCE,
  type SlashCommandCatalogStatus,
  type SlashCommandInfo,
};

const SESSION_SLASH_COMMANDS = [
  {
    name: 'compact',
    description: 'compact the current session context',
    hints: [],
  },
] satisfies SlashCommandInfo[];

/**
 * Convert a kilo SDK `Command.Info` into the trimmed wire shape.
 * The SDK's response shape is `unknown` to us at the type level, so accept a
 * loose object and validate the required fields.
 */
export function toSlashCommandInfo(raw: unknown): SlashCommandInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || r.name.length === 0) return null;
  return {
    name: r.name,
    description: typeof r.description === 'string' ? r.description : undefined,
    agent: typeof r.agent === 'string' ? r.agent : undefined,
    model: typeof r.model === 'string' ? r.model : undefined,
    source:
      r.source === 'command' || r.source === 'mcp' || r.source === 'skill' ? r.source : undefined,
    hints: Array.isArray(r.hints) ? r.hints.filter((h): h is string => typeof h === 'string') : [],
    subtask: typeof r.subtask === 'boolean' ? r.subtask : undefined,
  };
}

export type BoundedSlashCommandCatalog = {
  commands: SlashCommandInfo[];
  /** Rows removed to bring the catalog back inside its bounds. */
  dropped: number;
  /**
   * True when the returned catalog still exceeds a bound because the skill rows
   * alone are over it. The caller must report it instead of hiding skills silently.
   */
  overLimit: boolean;
};

/**
 * The status to report for a bounded catalog, or `undefined` when the catalog
 * is within every bound. An unbounded catalog adds nothing to the wire payload,
 * so an absent status always means "the whole catalog was sent".
 */
export function slashCommandCatalogStatus(
  bounded: BoundedSlashCommandCatalog
): SlashCommandCatalogStatus | undefined {
  return bounded.dropped > 0 || bounded.overLimit
    ? { dropped: bounded.dropped, overLimit: bounded.overLimit }
    : undefined;
}

type BoundedSelection = {
  kept: Uint8Array;
  keptCount: number;
  totalBytes: number;
  overLimit: boolean;
};

/**
 * Bound a catalog to the shared limits, giving up skill rows last.
 *
 * Skill rows survive the shared limits: non-skill rows fill the remaining count
 * budget in their original order, and if the payload is still over the byte
 * limit, non-skill rows are dropped from the end. When only skill rows remain
 * and the payload is still over the byte limit the skills are kept anyway, and
 * the result is flagged `overLimit` so the caller reports it. Only a skill row
 * past the catalog ceilings is dropped, and `dropped` counts it.
 */
export function boundSlashCommandCatalog(commands: SlashCommandInfo[]): BoundedSlashCommandCatalog {
  const bytes = serializeCommandBytes(commands);
  const selection = boundSerializedCatalog(commands, bytes);
  return {
    commands:
      selection.keptCount === commands.length
        ? commands
        : commands.filter((_, index) => selection.kept[index] === 1),
    dropped: commands.length - selection.keptCount,
    overLimit: selection.overLimit,
  };
}

function boundSerializedCatalog(
  commands: readonly SlashCommandInfo[],
  bytes: readonly number[]
): BoundedSelection {
  let skillCount = 0;
  // JSON array framing: `[]` is two bytes, and each comma between elements is one byte.
  let skillBytes = 2;
  const pastCeiling = new Uint8Array(commands.length);
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index];
    if (command.source !== 'skill') continue;
    const entryBytes = bytes[index];
    if (
      skillCount >= SLASH_COMMAND_CATALOG_CEILING_COMMANDS ||
      skillBytes + entryBytes + 1 > SLASH_COMMAND_CATALOG_CEILING_SERIALIZED_BYTES
    ) {
      pastCeiling[index] = 1;
      continue;
    }
    skillCount += 1;
    skillBytes += entryBytes + 1;
  }

  const countBudget = Math.max(0, SLASH_COMMAND_CATALOG_MAX_COMMANDS - skillCount);
  const kept = new Uint8Array(commands.length);
  let keptCount = 0;
  let nonSkillCount = 0;
  let totalBytes = 2;
  for (let index = 0; index < commands.length; index += 1) {
    if (pastCeiling[index] === 1) continue;
    const command = commands[index];
    if (command.source !== 'skill') {
      if (nonSkillCount >= countBudget) continue;
      nonSkillCount += 1;
    }
    kept[index] = 1;
    totalBytes += bytes[index] + (keptCount > 0 ? 1 : 0);
    keptCount += 1;
  }

  for (
    let scan = commands.length - 1;
    scan >= 0 && totalBytes > SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES;
    scan -= 1
  ) {
    const command = commands[scan];
    if (kept[scan] === 0 || command.source === 'skill') continue;
    kept[scan] = 0;
    totalBytes -= bytes[scan] + (keptCount > 1 ? 1 : 0);
    keptCount -= 1;
  }

  return {
    kept,
    keptCount,
    totalBytes,
    overLimit:
      keptCount > SLASH_COMMAND_CATALOG_MAX_COMMANDS ||
      totalBytes > SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  };
}

/**
 * Bound a catalog together with the session commands `commandsOrDefault` appends, so the status
 * describes the list that is sent. The appended commands always stay: another non-skill row gives
 * up its place, and when only skills are left the catalog is reported as over its limit.
 */
export function boundSessionSlashCommandCatalog(
  commands: SlashCommandInfo[]
): BoundedSlashCommandCatalog {
  const bytes = serializeCommandBytes(commands);
  const own = boundSerializedCatalog(commands, bytes);
  let ownCommands: SlashCommandInfo[];
  let ownBytes: number[];
  if (own.keptCount === commands.length) {
    ownCommands = commands;
    ownBytes = bytes;
  } else {
    ownCommands = [];
    ownBytes = [];
    for (let index = 0; index < commands.length; index += 1) {
      if (own.kept[index] !== 1) continue;
      ownCommands.push(commands[index]);
      ownBytes.push(bytes[index]);
    }
  }
  const appended = appendedSessionCommands(ownCommands);
  if (appended.length === 0) {
    return {
      commands: ownCommands,
      dropped: commands.length - own.keptCount,
      overLimit: own.overLimit,
    };
  }
  // Bounding drops rows from the end, so the appended rows lead here.
  const appendedBytes = serializeCommandBytes(appended);
  const combinedCommands = [...appended, ...ownCommands];
  const combinedBytes = [...appendedBytes, ...ownBytes];
  const together = boundSerializedCatalog(combinedCommands, combinedBytes);
  const kept = new Set<SlashCommandInfo>();
  for (let index = 0; index < combinedCommands.length; index += 1) {
    if (together.kept[index] === 1) kept.add(combinedCommands[index]);
  }
  const restored = appended.filter(command => !kept.has(command)).length;
  return {
    commands: [...ownCommands.filter(command => kept.has(command)), ...appended],
    dropped:
      commands.length - own.keptCount + (combinedCommands.length - together.keptCount) - restored,
    overLimit: together.overLimit || restored > 0,
  };
}

function serializeCommandBytes(commands: readonly SlashCommandInfo[]): number[] {
  const bytes = new Array<number>(commands.length);
  for (let index = 0; index < commands.length; index += 1) {
    bytes[index] = serializedEntryBytes(commands[index]);
  }
  return bytes;
}

function appendedSessionCommands(ownCommands: SlashCommandInfo[]): SlashCommandInfo[] {
  if (ownCommands.length === 0) {
    const missing = missingSessionCommands(DEFAULT_SLASH_COMMANDS);
    return missing.length > 0 ? [...DEFAULT_SLASH_COMMANDS, ...missing] : DEFAULT_SLASH_COMMANDS;
  }
  return missingSessionCommands(ownCommands);
}

function missingSessionCommands(commands: readonly SlashCommandInfo[]): SlashCommandInfo[] {
  let missing: SlashCommandInfo[] | undefined;
  for (const sessionCommand of SESSION_SLASH_COMMANDS) {
    if (commands.some(command => command.name === sessionCommand.name)) continue;
    (missing ??= []).push(sessionCommand);
  }
  return missing ?? [];
}

function serializedEntryBytes(command: SlashCommandInfo): number {
  return utf8ByteLength(JSON.stringify(command) ?? 'null');
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Return the provided command list when it is non-empty, otherwise fall back
 * to the hardcoded default catalog. Used both server-side (DO storage) and
 * client-side (hook) so empty always means "defaults" rather than "none yet".
 * Session actions such as compaction are local Kilo actions rather than
 * registered prompt commands, so append them when the live catalog omits them.
 */
export function commandsOrDefault(
  commands: SlashCommandInfo[] | null | undefined
): SlashCommandInfo[] {
  return withSessionSlashCommands(
    commands && commands.length > 0 ? commands : DEFAULT_SLASH_COMMANDS
  );
}

function withSessionSlashCommands(commands: SlashCommandInfo[]): SlashCommandInfo[] {
  const names = new Set(commands.map(command => command.name));
  const missing = SESSION_SLASH_COMMANDS.filter(command => !names.has(command.name));
  return missing.length > 0 ? [...commands, ...missing] : commands;
}
