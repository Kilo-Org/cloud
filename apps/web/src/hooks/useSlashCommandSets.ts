import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useManager } from '@/components/cloud-agent-next/CloudAgentProvider';
import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';
import { selectSlashCommands } from './slash-command-selection';

/**
 * Source of slash commands for the chat composer.
 *
 * Cloud Agent sessions read the manager's `availableCommands` Jotai atom,
 * hydrated by `commands.available` events sent by the cloud-agent worker on
 * every /stream connect (and any time the wrapper re-pushes the catalog).
 * Remote sessions read `remoteCommandState.commands`, the single published
 * state for the live CLI catalog. The active session type, also exposed by
 * the manager, drives which catalog (or fallbacks) the composer surfaces:
 *
 * - Cloud Agent sessions keep the historical pinned-default fallback so the
 *   new-session screen and empty-wrapper cases still get autocomplete.
 * - Remote sessions use only the exact live CLI catalog — empty stays empty
 *   and the Cloud Agent defaults are not substituted in.
 * - Read-only and unresolved (null) sessions expose no commands.
 *
 * `expansion` is vestigial — kept for type compatibility with the existing
 * `SlashCommand` UI shape, but unused now that ChatInput invokes the
 * structured `manager.send({ payload: { type: 'command', ... } })` path.
 */
export function useSlashCommandSets() {
  const manager = useManager();
  const commands = useAtomValue(manager.atoms.availableCommands);
  const remoteCommandState = useAtomValue(manager.atoms.remoteCommandState);
  const activeSessionType = useAtomValue(manager.atoms.activeSessionType);

  const availableCommands: SlashCommand[] = useMemo(
    () => selectSlashCommands(activeSessionType, commands, remoteCommandState.commands),
    [activeSessionType, commands, remoteCommandState.commands]
  );

  return {
    availableCommands,
    /** Single synthetic "set" so existing browse UI continues to render. */
    allSets: useMemo(
      () => [
        {
          id: 'kilo',
          name: 'Kilo',
          description: 'Project and MCP commands available in this session',
          prefix: '',
          commands: availableCommands,
        },
      ],
      [availableCommands]
    ),
  };
}
