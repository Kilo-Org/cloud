import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';
import { selectBrowseCommandSets } from './browse-command-sets';

const explicitCommands: SlashCommand[] = [
  { trigger: 'review', label: 'review', description: 'Review changes', expansion: '' },
  { trigger: 'custom', label: 'custom', description: 'Custom profile command', expansion: '' },
];

describe('selectBrowseCommandSets', () => {
  it('renders exactly the supplied commands', () => {
    const result = selectBrowseCommandSets(explicitCommands);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'kilo',
      name: 'Kilo',
      description: 'Project and MCP commands available in this session',
      prefix: '',
    });
    expect(result[0].commands).toEqual(explicitCommands);
  });

  it('preserves an empty command list exactly', () => {
    const result = selectBrowseCommandSets([]);
    expect(result).toHaveLength(1);
    expect(result[0].commands).toEqual([]);
  });
});
