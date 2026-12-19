import {
  DEFAULT_SLASH_COMMANDS,
  DEFAULT_SLASH_COMMANDS_SOURCE,
  type SlashCommandInfo,
} from './default-slash-commands.generated';

export { DEFAULT_SLASH_COMMANDS, DEFAULT_SLASH_COMMANDS_SOURCE, type SlashCommandInfo };

const SESSION_SLASH_COMMANDS = [
  {
    name: 'compact',
    description: 'compact the current session context',
    hints: [],
  },
] satisfies SlashCommandInfo[];

/** Parsed result of "/name rest of the line" from the chat composer. */
export type SlashCommandInvocation = {
  command: string;
  arguments: string;
};

const SLASH_RE = /^\s*\/([\w.-]+)(?:\s+([\s\S]*))?\s*$/;

/**
 * Parse a chat input string of the form "/<name> [args...]".
 * Returns null if the input is not a slash invocation. Args are joined back
 * into a single string and passed verbatim — kilo handles `$1/$2/$ARGUMENTS`
 * substitution against the command template.
 */
export function parseSlashInvocation(text: string): SlashCommandInvocation | null {
  const match = SLASH_RE.exec(text);
  if (!match) return null;
  const [, command, rest] = match;
  return {
    command,
    arguments: rest?.trim() ?? '',
  };
}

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

/**
 * Catalog bounds shared with the remote CLI catalog
 * (`packages/cloud-agent-sdk/src/schemas.ts`). The cloud-agent path builds its
 * own catalog in the wrapper and now carries skill rows too, so it must respect
 * the same 256-command / 512 KiB limits the composer is sized for.
 */
export const SLASH_COMMAND_CATALOG_MAX_COMMANDS = 256;
export const SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES = 512 * 1024;

export type BoundedSlashCommandCatalog = {
  commands: SlashCommandInfo[];
  /** Non-skill rows removed to bring the catalog back inside its bounds. */
  dropped: number;
  /**
   * True when the returned catalog still exceeds a bound because the skill rows
   * alone are over it. Skills are never truncated, so the caller must report
   * the full catalog instead of hiding skills silently.
   */
  overLimit: boolean;
};

/**
 * The bound status a client needs to tell the reader that the catalog the
 * wrapper sent is not the whole catalog: `dropped` non-skill rows are missing,
 * and `overLimit` means the rows kept still exceed a bound because the skill
 * rows alone are over it.
 */
export type SlashCommandCatalogStatus = {
  dropped: number;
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

/**
 * Bound a catalog to the shared limits without ever truncating a skill row.
 *
 * Skill rows always survive: non-skill rows fill the remaining count budget in
 * their original order, and if the payload is still over the byte limit,
 * non-skill rows are dropped from the end. When only skill rows remain and the
 * payload is still over the byte limit the skills are kept anyway, so a skill
 * is never truncated; the result is flagged `overLimit` so the caller reports
 * the full catalog instead of hiding skills silently.
 */
export function boundSlashCommandCatalog(commands: SlashCommandInfo[]): BoundedSlashCommandCatalog {
  const entryBytes: number[] = [];
  let skillCount = 0;
  for (const command of commands) {
    if (command.source === 'skill') skillCount += 1;
    entryBytes.push(serializedEntryBytes(command));
  }

  const countBudget = Math.max(0, SLASH_COMMAND_CATALOG_MAX_COMMANDS - skillCount);
  const kept = new Uint8Array(commands.length).fill(1);
  let keptCount = 0;
  let nonSkillCount = 0;
  // JSON array framing: `[]` is two bytes, and each comma between elements is one byte.
  let totalBytes = 2;
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index]!;
    if (command.source !== 'skill') {
      if (nonSkillCount >= countBudget) {
        kept[index] = 0;
        continue;
      }
      nonSkillCount += 1;
    }
    totalBytes += entryBytes[index]! + (keptCount > 0 ? 1 : 0);
    keptCount += 1;
  }

  let scan = commands.length - 1;
  while (totalBytes > SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES) {
    while (scan >= 0 && (kept[scan] === 0 || commands[scan]?.source === 'skill')) scan -= 1;
    if (scan < 0) break;
    kept[scan] = 0;
    totalBytes -= entryBytes[scan]! + (keptCount > 1 ? 1 : 0);
    keptCount -= 1;
    scan -= 1;
  }

  const bounded =
    keptCount === commands.length ? commands : commands.filter((_, index) => kept[index] === 1);
  return {
    commands: bounded,
    dropped: commands.length - keptCount,
    overLimit:
      keptCount > SLASH_COMMAND_CATALOG_MAX_COMMANDS ||
      totalBytes > SLASH_COMMAND_CATALOG_MAX_SERIALIZED_BYTES,
  };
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
