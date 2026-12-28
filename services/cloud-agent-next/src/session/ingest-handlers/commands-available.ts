import { z } from 'zod';
import {
  SLASH_COMMAND_CATALOG_MAX_HINTS,
  SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH,
} from '@kilocode/app-shared/cloud-agent';
import { slashCommandCatalogStatusSchema } from '@kilocode/cloud-agent-sdk/schemas';
import type { CommandsAvailableData } from '../../shared/protocol.js';
import {
  boundSessionSlashCommandCatalog,
  slashCommandCatalogStatus,
  toSlashCommandInfo,
  type SlashCommandInfo,
} from '../../shared/slash-commands.js';

export type CommandsAvailableContext = {
  /**
   * Persist the catalog and its bound status in DO storage. The payload is the
   * same shape a connecting client is hydrated with (`CommandsAvailableData`).
   */
  setAvailableCommands: (data: CommandsAvailableData) => Promise<void>;
  logger: {
    info: (msg: string, data?: object) => void;
    warn: (msg: string, data?: object) => void;
  };
};

export const commandsPayloadSchema = z.object({
  commands: z.array(z.unknown()),
  // The notice is a nicety and the catalog is essential, so a malformed status
  // is dropped instead of rejecting the event and losing the catalog.
  catalogStatus: slashCommandCatalogStatusSchema.optional().catch(undefined),
});

/**
 * Cuts the display fields of one row to the shared bounds. A longer name, agent or model is an
 * identifier that a cut would change, so its row is dropped.
 */
function boundRow(command: SlashCommandInfo): SlashCommandInfo | null {
  if (
    [command.name, command.agent, command.model].some(
      value => value !== undefined && value.length > SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH
    )
  ) {
    return null;
  }
  return {
    ...command,
    description: command.description?.slice(0, SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH),
    hints: command.hints
      .slice(0, SLASH_COMMAND_CATALOG_MAX_HINTS)
      .map(hint => hint.slice(0, SLASH_COMMAND_CATALOG_MAX_STRING_LENGTH)),
  };
}

/**
 * Validate the wrapper-supplied catalog and persist it to DO storage.
 * Items that fail validation are dropped silently — we'd rather hand the
 * client a partially trimmed list than reject the whole event. The catalog
 * comes from inside the sandbox, so its bounds are applied again here.
 *
 * A `catalogStatus` that fails validation is dropped too: the catalog still
 * reaches the client, and only the notice about the bound is lost.
 */
export async function handleCommandsAvailable(
  data: unknown,
  ctx: CommandsAvailableContext
): Promise<void> {
  const parsed = commandsPayloadSchema.safeParse(data);
  if (!parsed.success) {
    ctx.logger.warn('commands.available payload missing commands array');
    return;
  }

  const validated: SlashCommandInfo[] = [];
  let oversized = 0;
  for (const item of parsed.data.commands) {
    const trimmed = toSlashCommandInfo(item);
    if (trimmed === null) continue;
    const row = boundRow(trimmed);
    if (row === null) oversized += 1;
    else validated.push(row);
  }

  const catalog = boundSessionSlashCommandCatalog(validated);
  const bounded = { ...catalog, dropped: catalog.dropped + oversized };
  const toPersist = bounded.commands;
  const reported = parsed.data.catalogStatus;
  const catalogStatus =
    reported === undefined
      ? slashCommandCatalogStatus(bounded)
      : {
          dropped: reported.dropped + bounded.dropped,
          overLimit: reported.overLimit || bounded.overLimit,
        };
  await ctx.setAvailableCommands({
    commands: toPersist,
    ...(catalogStatus ? { catalogStatus } : {}),
  });
  ctx.logger.info('Cached slash command catalog', {
    count: toPersist.length,
    ...(catalogStatus ? { catalogStatus } : {}),
  });
}
