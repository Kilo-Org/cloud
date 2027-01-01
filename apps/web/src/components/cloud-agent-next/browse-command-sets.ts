import type { CommandSet, SlashCommand } from '@/lib/cloud-agent/slash-commands';

/**
 * Build the synthetic Kilo command set that BrowseCommandsDialog renders.
 *
 * Callers pass their exact slash-command list (e.g. NewSessionPanel and
 * CloudComposer) so the browse dialog matches the adjacent autocomplete.
 */
export function selectBrowseCommandSets(commands: SlashCommand[]): CommandSet[] {
  return [
    {
      id: 'kilo',
      name: 'Kilo',
      description: 'Project and MCP commands available in this session',
      prefix: '',
      commands,
    },
  ];
}
